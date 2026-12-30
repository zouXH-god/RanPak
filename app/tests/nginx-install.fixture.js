const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const nginx = require('../services/server-group-plugins/nginx');
const { quote: q } = require('../services/server-group-plugins/nginx-config');

// All absolute installation paths are redirected into a disposable fixture.
// Every network, package-manager and service command is a local stub.
module.exports = function installTests(sh) {
    const scenarios = [
        { distro: 'ubuntu', version: '24.04', code: 'noble', channel: 'stable' },
        { distro: 'debian', version: '13', code: 'trixie', channel: 'mainline', proxyUrl: 'http://user:never-log-this@proxy.test:3128' },
        { distro: 'rocky', version: '9.5', code: '', channel: 'stable' },
        { distro: 'rhel', version: '10.0', code: '', channel: 'mainline', proxyUrl: 'http://user:never-log-this@proxy.test:3128' },
        { distro: 'ubuntu', version: '24.04', code: 'noble', channel: 'stable', enableOnBoot: false, startAfterInstall: false },
        { distro: 'debian', version: '12', code: 'bookworm', channel: 'stable', badKey: true },
        { distro: 'ubuntu', version: '20.04', code: 'focal', channel: 'stable', unsupported: true },
        { distro: 'alpine', version: '3.24', code: '', channel: 'stable', unsupported: true },
        { distro: 'ubuntu', version: '24.04', code: 'noble', channel: 'stable', proxyUrl: 'http://user:never-log-this@proxy.test:3128', failPackage: true },
    ];
    for (const scenario of scenarios) {
        const root = '/tmp/ranpak-nginx-package-fixture-' + crypto.randomUUID();
        const install = nginx.installation(scenario).replace(/\/etc\//g, root + '/etc/').replace(/\/usr\//g, root + '/usr/').replace(/\/run\/systemd\/system/g, root + '/run/systemd/system').replace(/\/run\/lock/g, root + '/run/lock');
        const mocks = {
            id: '#!/bin/sh\nprintf "0\\n"\n',
            systemctl: '#!/bin/sh\nprintf "systemctl %s\\n" "$*" >> "$FIXTURE_TRACE"\n',
            'apt-get': '#!/bin/sh\nprintf "apt-get %s\\n" "$*" >> "$FIXTURE_TRACE"\nif [ "$FAIL_PACKAGE" = yes ]; then printf "proxy never-log-this failure\\n" >&2; exit 1; fi\n',
            dpkg: '#!/bin/sh\nprintf "amd64\\n"\n',
            'apt-cache': '#!/bin/sh\nprintf " nginx | 1.30.0-1~noble | https://nginx.org/packages/ubuntu noble/nginx amd64 Packages\\n nginx | 1.31.0-1~trixie | https://nginx.org/packages/mainline/debian trixie/nginx amd64 Packages\\n nginx | 1.30.0-1~bookworm | https://nginx.org/packages/debian bookworm/nginx amd64 Packages\\n"\n',
            curl: `#!/bin/sh
printf 'curl %s\\n' "$*" >> "$FIXTURE_TRACE"
out=''
while [ "$#" -gt 0 ]; do if [ "$1" = -o ]; then shift; out=$1; fi; shift; done
printf 'Architectures: amd64 arm64\\n' > "$out"
`,
            gpg: `#!/bin/sh
case " $* " in
  *' --fingerprint '*) if [ "$BAD_KEY" = yes ]; then printf 'fpr:::::::::WRONG:\\n'; else printf 'fpr:::::::::${nginx.SIGNING_FINGERPRINT}:\\n'; fi;;
  *' --export '*) printf 'verified-key\\n';;
esac
`,
            dnf: `#!/bin/sh
printf 'dnf %s\\n' "$*" >> "$FIXTURE_TRACE"
case " $* " in *' list '*) printf 'nginx.x86_64 1.30.0-1.el9.ngx ranpak-nginx\\n';; esac
`,
            rpm: '#!/bin/sh\nprintf "rpm %s\\n" "$*" >> "$FIXTURE_TRACE"\n',
            uname: '#!/bin/sh\nprintf "x86_64\\n"\n',
            flock: '#!/bin/sh\nexit 0\n',
        };
        const script = `set -eu
root=${q(root)}
mkdir -p "$root/bin" "$root/etc/nginx" "$root/usr/sbin" "$root/run/systemd/system"
trap 'rm -rf -- "$root"' EXIT
export FIXTURE_TRACE="$root/trace" BAD_KEY=${q(scenario.badKey ? 'yes' : 'no')} FAIL_PACKAGE=${q(scenario.failPackage ? 'yes' : 'no')}
export PATH="$root/bin:$PATH"
printf '%s\\n' ${q(`ID=${scenario.distro}`)} ${q(`VERSION_ID=${scenario.version}`)} ${q(`VERSION_CODENAME=${scenario.code}`)} > "$root/etc/os-release"
printf 'keep-existing-config\\n' > "$root/etc/nginx/nginx.conf"
printf '#!/bin/sh\\nexit 0\\n' > "$root/usr/sbin/nginx"
printf '#!/bin/sh\\nexit 0\\n' > "$root/usr/sbin/policy-rc.d"
cp "$root/usr/sbin/policy-rc.d" "$root/policy.original"
chmod +x "$root/usr/sbin/nginx" "$root/usr/sbin/policy-rc.d"
${Object.entries(mocks).map(([name, body]) => `cat > "$root/bin/${name}" <<'MOCK_${name.replace(/-/g, '_')}'\n${body}\nMOCK_${name.replace(/-/g, '_')}\nchmod +x "$root/bin/${name}"`).join('\n')}
cat > "$root/install.sh" <<'INSTALL_FIXTURE'
${install}
INSTALL_FIXTURE
result=0
sh "$root/install.sh" > "$root/stdout" 2> "$root/stderr" || result=$?
cat "$root/stdout" "$root/stderr"
${scenario.badKey || scenario.unsupported || scenario.failPackage ? '[ "$result" -ne 0 ]' : '[ "$result" = 0 ]'}
grep -q 'keep-existing-config' "$root/etc/nginx/nginx.conf"
cmp "$root/usr/sbin/policy-rc.d" "$root/policy.original"
if grep -q never-log-this "$root/stdout" "$root/stderr"; then printf 'credential leak\\n' >&2; exit 93; fi
${!scenario.badKey && !scenario.unsupported && !scenario.failPackage ? `grep -q 'https://nginx.org/packages' "$root/trace"
${scenario.enableOnBoot === false ? "if grep -q 'systemctl enable' \"$root/trace\"; then exit 94; fi" : "grep -q 'systemctl enable nginx' \"$root/trace\""}
${scenario.startAfterInstall === false ? "if grep -q 'systemctl restart' \"$root/trace\"; then exit 95; fi" : "grep -q 'systemctl restart nginx' \"$root/trace\""}
${scenario.proxyUrl ? "grep -q 'proxy.test:3128' \"$root/trace\"" : ':'}` : ':'}
`;
        const result = spawnSync(sh, ['-s'], { input: script, encoding: 'utf8', timeout: 30000, env: { ...process.env, MSYS2_ARG_CONV_EXCL: '*' } });
        assert.equal(result.status, 0, `${scenario.distro} ${scenario.version} ${scenario.channel}: ${result.stdout}\n${result.stderr}`);
    }
};
