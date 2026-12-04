const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

for (const accessRestored of [true, false]) {
  test(`OAuth callback verifies the saved refresh grant when access ${accessRestored ? "returns" : "is still unavailable"}`, async () => {
    const handlers = new Map();
    const credentials = [];
    const healthWrites = [];
    const reconciliations = [];
    const connection = { id: 4, calendar_id: "calendar", refresh_token: "new-grant" };
    const dependencies = {
      express: { Router: () => ({
        get: (route, handler) => handlers.set(route, handler),
        post() {},
      }) },
      googleapis: { google: { calendar: () => ({ calendarList: {
        list: async () => ({ data: { items: [] } }),
        get: async ({ calendarId }) => {
          assert.equal(calendarId, connection.calendar_id);
          if (!accessRestored) throw { response: { data: { error: "invalid_grant" } } };
        },
      } }) } },
      "../services/googleCalendar/googleCalendarAuth": {
        getOAuthClient: () => ({ setCredentials: value => credentials.push(value) }),
        exchangeCodeForTokens: async () => ({ access_token: "initial-access", refresh_token: "new-grant" }),
      },
      "../services/googleCalendar/googleCalendarStore": {
        upsertGoogleCalendarConnection: async () => connection.id,
        getGoogleCalendarConnection: async () => connection,
        markGoogleCalendarConnectionHealth: async health => healthWrites.push(health),
      },
      "../services/googleCalendar/googleCalendarSyncSettings": { isGoogleCalendarSyncEnabled: async () => true },
      "../services/googleCalendar/googleTripSync": {
        reconcileTripsToGoogle: async options => reconciliations.push(options),
      },
      "../services/authPublicUrlSettings": {
        resolveAuthPublicUrlSettings: async () => ({ effectivePublicBaseUrl: "https://denmark.example" }),
      },
      "../services/systemActivityLog": { logRequestActivity: async () => {} },
    };
    vm.runInNewContext(fs.readFileSync(require.resolve("../routes/googleCalendar"), "utf8"), {
      module: { exports: {} },
      require: name => dependencies[name] || {},
      console: { log() {} },
    });

    await handlers.get("/callback")({
      query: { code: "code", state: "state" },
      session: { googleCalendarState: "state", googleCalendarRedirectUri: "https://denmark.example/callback" },
      auth: { kind: "user", userId: 2 },
    }, {
      redirect: location => assert.equal(location, "https://denmark.example/settings?googleCalendar=connected"),
    }, error => { throw error; });

    assert.equal(credentials.at(-1).refresh_token, "new-grant");
    assert.equal(credentials.at(-1).access_token, undefined);
    assert.equal(healthWrites[0].connection, connection);
    assert.equal(healthWrites[0].tokenStatus, accessRestored ? "valid" : "invalid");
    assert.equal(healthWrites[0].tokenError, accessRestored ? null : "invalid_grant");
    assert.equal(reconciliations.length, accessRestored ? 1 : 0);
  });
}
