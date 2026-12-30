const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const INSTALL_DOCS_URL = 'https://learn.chatgpt.com/docs/codex/cli#getting-started';

function run(file, args, options = {}) {
    return new Promise((resolve) => {
        execFile(file, args, { windowsHide: true, timeout: options.timeout || 15000, shell: options.shell || false }, (error, stdout, stderr) => {
            resolve({
                ok: !error,
                code: typeof error?.code === 'number' ? error.code : (!error ? 0 : -1),
                stdout: String(stdout || '').trim(),
                stderr: String(stderr || error?.message || '').trim(),
            });
        });
    });
}

function runTool(name, args, options = {}) {
    if (process.platform !== 'win32') return run(name, args, options);
    return run(name, args, { ...options, shell: true });
}

async function getStatus() {
    const codex = await runTool('codex', ['--version']);
    const npm = await runTool('npm', ['--version']);
    return {
        installed: codex.ok,
        version: codex.ok ? codex.stdout : '',
        npmAvailable: npm.ok,
        npmVersion: npm.ok ? npm.stdout : '',
        installCommand: 'npm install --global @openai/codex',
        docsUrl: INSTALL_DOCS_URL,
    };
}

async function install() {
    const npm = await runTool('npm', ['install', '--global', '@openai/codex'], { timeout: 10 * 60 * 1000 });
    if (!npm.ok) throw new Error(npm.stderr || 'Codex CLI 安装失败');
    const status = await getStatus();
    if (!status.installed) throw new Error('安装命令已结束，但仍未在 PATH 中检测到 codex；请重启 ran-pak 后重试');
    return status;
}

async function findCodexExecutable() {
    if (process.platform !== 'win32') return 'codex';
    const onPath = await run('where.exe', ['codex.exe']);
    const nativeOnPath = onPath.ok && onPath.stdout.split(/\r?\n/).find(candidate => fs.existsSync(candidate.trim()));
    if (nativeOnPath) return nativeOnPath.trim();
    const codexRoot = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const standalone = [
        path.join(codexRoot, 'bin', 'codex.exe'),
        path.join(codexRoot, 'packages', 'standalone', 'current', 'bin', 'codex.exe'),
        path.join(codexRoot, 'packages', 'standalone', 'current', 'codex.exe'),
    ].find(candidate => fs.existsSync(candidate));
    if (standalone) return standalone;
    const npmRootResult = await runTool('npm', ['root', '--global']);
    if (!npmRootResult.ok || !npmRootResult.stdout) throw new Error('无法定位 Codex CLI 的全局安装目录');
    const target = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    const platformPackage = process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64';
    const packageRoot = path.join(npmRootResult.stdout.trim(), '@openai', 'codex');
    const candidates = [
        path.join(packageRoot, 'node_modules', '@openai', platformPackage, 'vendor', target, 'codex', 'codex.exe'),
        path.join(packageRoot, 'vendor', target, 'codex', 'codex.exe'),
        path.join(packageRoot, 'node_modules', '@openai', platformPackage, 'vendor', target, 'bin', 'codex.exe'),
        path.join(packageRoot, 'vendor', target, 'bin', 'codex.exe'),
    ];
    const executable = candidates.find((candidate) => fs.existsSync(candidate));
    if (!executable) throw new Error('已检测到 Codex CLI，但无法定位 codex.exe；请重新安装 Codex CLI');
    return executable;
}

async function protectSensitiveFile(filePath) {
    if (process.platform !== 'win32') {
        fs.chmodSync(filePath, 0o600);
        return;
    }
    const identity = await run('whoami.exe', ['/user', '/fo', 'csv', '/nh']);
    const sid = identity.stdout.match(/S-\d+(?:-\d+)+/)?.[0];
    if (!identity.ok || !sid) throw new Error('无法获取当前 Windows 用户 SID');
    const acl = await run('icacls.exe', [filePath, '/inheritance:r', '/grant:r', `*${sid}:(F)`]);
    if (!acl.ok) throw new Error(`无法保护临时私钥文件权限：${acl.stderr || acl.stdout}`);
}

function createPrompt(firstRequest, guidance, scope = 'ssh') {
    return [
        guidance.trim(),
        '',
        scope === 'server-group'
            ? '本次会话通过 ranpak_ssh MCP 绑定到 RanPak 中已授权的服务器组。使用 server_group_* 工具检查和提交任务，所有修改操作需在应用中由用户确认。不要使用本机 ssh，不要索取密码、私钥或口令。'
            : '本次会话已通过 ran-pak MCP 工具绑定到当前应用中已连接的 SSH 服务器。所有服务器操作必须使用 ranpak_ssh 提供的工具完成，不要运行本机 ssh 命令，不要询问或推测服务器 IP、用户名、密码、私钥或口令。先检查现状，再做最小范围修改。',
        '',
        '用户的第一个要求：',
        firstRequest.trim(),
    ].join('\n');
}

async function launchWindows(session, codexExecutable) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ranpak-codex-'));
    const promptPath = path.join(tempDir, 'prompt.txt');
    const bridgePath = path.join(tempDir, 'bridge.json');
    const prompt = createPrompt(session.firstRequest, session.guidance, session.scope);
    fs.writeFileSync(promptPath, prompt, { encoding: 'utf8', mode: 0o600 });
    fs.writeFileSync(bridgePath, JSON.stringify(session.bridge), { encoding: 'utf8', mode: 0o600 });
    await protectSensitiveFile(bridgePath);
    const escapedPath = promptPath.replace(/'/g, "''");
    const escapedBridgePath = bridgePath.replace(/'/g, "''");
    const escapedDir = tempDir.replace(/'/g, "''");
    const escapedExecutable = codexExecutable.replace(/'/g, "''");
    const script = `$Host.UI.RawUI.WindowTitle='ran-pak Codex SSH'; $promptPath='${escapedPath}'; $bridgePath='${escapedBridgePath}'; $tempDir='${escapedDir}'; $codexExe='${escapedExecutable}'; $bridge=$null; try { $prompt=[IO.File]::ReadAllText($promptPath); $bridge=Get-Content -LiteralPath $bridgePath -Raw | ConvertFrom-Json; Remove-Item -LiteralPath $promptPath,$bridgePath -Force; $env:RANPAK_SSH_BRIDGE_TOKEN=$bridge.token; $urlConfig='mcp_servers.ranpak_ssh.url="' + $bridge.url + '"'; & $codexExe --no-alt-screen --config $urlConfig --config 'mcp_servers.ranpak_ssh.bearer_token_env_var="RANPAK_SSH_BRIDGE_TOKEN"' --config 'mcp_servers.ranpak_ssh.required=true' --config 'mcp_servers.ranpak_ssh.default_tools_approval_mode="auto"' $prompt } catch { Write-Host ''; Write-Host ('Codex 启动失败: ' + $_.Exception.Message) -ForegroundColor Red } finally { if ($bridge) { try { Invoke-WebRequest -Method Delete -Uri $bridge.revokeUrl -Headers @{ Authorization=('Bearer ' + $bridge.token) } -UseBasicParsing | Out-Null } catch {} }; Remove-Item Env:RANPAK_SSH_BRIDGE_TOKEN -ErrorAction SilentlyContinue; Remove-Item -LiteralPath $tempDir -Force -ErrorAction SilentlyContinue }`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const launcher = `$process=Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoLogo','-NoExit','-EncodedCommand','${encoded}') -PassThru; if ($null -eq $process) { throw '无法创建 Codex 终端进程' }; Write-Output $process.Id`;
    const launcherEncoded = Buffer.from(launcher, 'utf16le').toString('base64');
    const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', launcherEncoded], { timeout: 15000 });
    if (!result.ok || !/^\d+$/.test(result.stdout.trim())) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
        throw new Error(result.stderr || result.stdout || '无法启动 Codex 终端窗口');
    }
    return { pid: Number(result.stdout.trim()) };
}

async function startSession({ bridge, firstRequest = '', guidance = '', scope = 'ssh' }) {
    if (!bridge?.url || !bridge?.token || !bridge?.revokeUrl) throw new Error('ran-pak SSH 会话通道无效');
    if (!firstRequest.trim()) throw new Error('请输入第一个要求');
    if (process.platform !== 'win32') throw new Error('当前版本暂只支持在 Windows 中启动本机 Codex 交互终端');
    const codexExecutable = await findCodexExecutable();
    const launched = await launchWindows({
        bridge,
        scope,
        firstRequest,
        guidance: guidance || '你是一名谨慎的远程服务器运维助手。',
    }, codexExecutable);
    return { started: true, pid: launched.pid };
}

module.exports = { getStatus, install, startSession, findCodexExecutable, createPrompt, protectSensitiveFile, INSTALL_DOCS_URL };
