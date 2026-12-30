const assert = require("assert");
const CloudflareDnsProvider = require("../services/dns/providers/cloudflare");

async function captureHeaders(config) {
    const originalFetch = global.fetch;
    let captured;
    global.fetch = async (_url, options) => {
        captured = options.headers;
        return {
            ok: true,
            json: async () => ({ success: true, result: [] }),
        };
    };
    try {
        await new CloudflareDnsProvider(config).listDomains();
        return captured;
    } finally {
        global.fetch = originalFetch;
    }
}

(async () => {
    const tokenHeaders = await captureHeaders({
        auth_mode: "api_token",
        access_key_secret: "token-value",
    });
    assert.equal(tokenHeaders.Authorization, "Bearer token-value");
    assert.equal(tokenHeaders["X-Auth-Email"], undefined);
    assert.equal(tokenHeaders["X-Auth-Key"], undefined);

    const legacyTokenHeaders = await captureHeaders({ access_key_id: "legacy-token" });
    assert.equal(legacyTokenHeaders.Authorization, "Bearer legacy-token");

    const globalKeyHeaders = await captureHeaders({
        auth_mode: "global_api_key",
        access_key_id: "owner@example.com",
        access_key_secret: "global-key",
    });
    assert.equal(globalKeyHeaders.Authorization, undefined);
    assert.equal(globalKeyHeaders["X-Auth-Email"], "owner@example.com");
    assert.equal(globalKeyHeaders["X-Auth-Key"], "global-key");

    assert.throws(
        () => new CloudflareDnsProvider({ auth_mode: "global_api_key" }).authHeaders(),
        /需要邮箱和 Global API Key/,
    );

    console.log("cloudflare dns auth tests passed");
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
