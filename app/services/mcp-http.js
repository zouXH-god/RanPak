const express = require('express');
const { createMcpExpressApp: sdkApp } = require('@modelcontextprotocol/sdk/server/express.js');

// Text-file and script tools accept more than Express's default 100KB.
// Parse once at the shared limit, then retain the SDK's host validation.
function createMcpExpressApp(options = {}) {
    const app = express();
    app.use(express.json({ limit: '16mb' }));
    app.use(sdkApp(options));
    return app;
}
module.exports = { createMcpExpressApp };
