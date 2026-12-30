const assert = require('assert');
const net = require('net');
const { SshRuntime } = require('../services/ssh');

async function availablePort() {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
    });
    const port = server.address().port;
    await new Promise((resolve) => server.close(resolve));
    return port;
}

async function waitFor(predicate, timeoutMs = 1000) {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error('等待条件超时');
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

(async () => {
    const runtime = Object.create(SshRuntime.prototype);
    runtime.sessions = new Map();
    runtime.tunnels = new Map();
    runtime.transfers = new Map();
    runtime.nextTunnelId = 1;
    runtime.onSessionClosed = () => {};

    const session = {
        profileId: 'profile-1',
        status: 'connected',
        client: {
            forwardOut() { throw new Error('Not connected'); },
        },
        hopClients: [],
        shells: new Map(),
        sftp: null,
    };
    runtime.sessions.set(session.profileId, session);

    const localPort = await availablePort();
    const tunnel = await runtime.startLocalTunnel(session, { id: session.profileId, name: 'Test' }, {
        localHost: '127.0.0.1',
        localPort,
        remoteHost: '127.0.0.1',
        remotePort: 22,
    });

    const socket = net.connect(localPort, '127.0.0.1');
    socket.on('error', () => {});
    await new Promise((resolve) => socket.once('close', resolve));
    assert.equal(runtime.tunnels.get(tunnel.id).error, 'SSH 连接已断开');

    runtime.markDisconnected(session.profileId, session);
    await waitFor(() => !runtime.tunnels.has(tunnel.id));
    assert.equal(session.status, 'disconnected');
    assert.equal(runtime.tunnels.has(tunnel.id), false);

    let tcpHandler;
    const remoteSession = {
        profileId: 'profile-2',
        status: 'connected',
        client: {
            on(event, handler) { if (event === 'tcp connection') tcpHandler = handler; },
            forwardIn(host, port, callback) { callback(null, port); },
            unforwardIn(host, port, callback) { callback(); },
        },
    };
    runtime.sessions.set(remoteSession.profileId, remoteSession);
    const target = net.createServer((client) => client.pipe(client));
    await new Promise((resolve, reject) => {
        target.once('error', reject);
        target.listen(0, '127.0.0.1', resolve);
    });
    const targetPort = target.address().port;
    const remote = await runtime.startRemoteTunnel(remoteSession, { id: remoteSession.profileId, name: 'Remote' }, {
        bindHost: '0.0.0.0',
        bindPort: 18080,
        localHost: '127.0.0.1',
        localPort: targetPort,
    });
    assert.equal(remote.status, 'running');
    assert.equal(typeof tcpHandler, 'function');

    const { Duplex } = require('stream');
    let echoed = '';
    const incoming = new Duplex({
        read() {},
        write(chunk, encoding, callback) {
            echoed += chunk.toString();
            callback();
        },
    });
    tcpHandler({ destPort: 18080 }, () => incoming, () => assert.fail('不应拒绝远程连接'));
    incoming.push('remote-forward-ok');
    await waitFor(() => echoed === 'remote-forward-ok');
    assert.equal(echoed, 'remote-forward-ok');
    await runtime.stopTunnel(remote.id);
    assert.equal(runtime.tunnels.has(remote.id), false);
    await new Promise((resolve) => target.close(resolve));

    console.log('ssh tunnel lifecycle tests passed');
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
