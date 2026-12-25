param([switch]$RegisterDemo, [int]$Port=3000)
$ErrorActionPreference = 'Stop'
$base = "http://127.0.0.1:$Port"
$email = Read-Host 'Twiggy demo email (e.g. demo@example.com)'
$password = Read-Host 'Twiggy password (12-128 characters, use a separate test password)' -AsSecureString
$credential = [pscredential]::new($email.Trim(), $password)
$login = @{ email = $credential.UserName; password = $credential.GetNetworkCredential().Password }
$contentType = 'application/json; charset=utf-8'
$headers = @{}
if ($RegisterDemo) {
    Write-Host 'Registering demo account...'
    $registration = $login.Clone()
    $registration.name = 'Local demo'
    Invoke-RestMethod -Method Post -Uri "$base/api/register" -ContentType $contentType -TimeoutSec 20 -UseBasicParsing -Body ($registration | ConvertTo-Json) | Out-Null
}
Write-Host 'Signing in...'
$auth = Invoke-RestMethod -Method Post -Uri "$base/api/login" -ContentType $contentType -TimeoutSec 20 -UseBasicParsing -Body ($login | ConvertTo-Json)
$login = $registration = $credential = $null
if ($auth.token -notmatch '^tg_[A-Za-z0-9_-]{43}$') { throw 'Unexpected token format.' }

# The deployed API has no profile or address creation route. Identify the signed-in
# account inside the API container. Only a new registration enables provisioning.
$provision = @'
import {Pool} from "pg";
import {identify} from "./src/domain.ts";
const pool=new Pool({connectionString:process.env.DATABASE_URL});
try {
 const id=await identify(pool,"Bearer "+process.env.TWIGGY_TOKEN);
 if(!id) throw Error("Login expired");
 if(process.argv[2]==="True") {
  await pool.query("WITH created AS (INSERT INTO profiles(user_id,city,diet_tag,allergies,budget) VALUES($1,'Bengaluru','veg','{peanut}',40000) RETURNING user_id) INSERT INTO addresses(user_id,address,lat,lng) SELECT user_id,'Demo address, Bengaluru',13.04,77.61 FROM created",[id]);
 }
 const {rows}=await pool.query("SELECT id FROM addresses WHERE user_id=$1 ORDER BY id",[id]);
 for(const row of rows) console.log("Saved address_id: "+row.id);
} finally {await pool.end()}
'@
Push-Location (Join-Path $PSScriptRoot '..')
try {
    $env:TWIGGY_TOKEN = $auth.token
    Write-Host 'Checking demo profile and address...'
    $provision | docker compose exec -T -e TWIGGY_TOKEN api node --input-type=module - $RegisterDemo.IsPresent.ToString()
    if ($LASTEXITCODE -ne 0) { throw 'Demo setup failed. Check Docker Compose logs.' }
} finally { Pop-Location }
$headers.Authorization = "Bearer $env:TWIGGY_TOKEN"
$headers.Accept = 'application/json, text/event-stream'
$headers['MCP-Protocol-Version'] = '2025-11-25'
Write-Host 'Checking MCP tools...'
$reply = Invoke-WebRequest -UseBasicParsing -TimeoutSec 20 -ContentType $contentType -Method Post -Uri "$base/mcp" -Headers $headers -Body '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
$text = $reply.Content
if ($text -is [byte[]]) { $text = [Text.Encoding]::UTF8.GetString($text) }
if ($text -match '(?m)^data:\s*(\{.*\})') { $text = $Matches[1] }
$tools = ($text | ConvertFrom-Json).result.tools
if (!$tools) { throw 'MCP discovery failed.' }
Write-Host "Tools: $($tools.name -join ', ')"
