import { plugin } from "bun";

// Test harness only. Points the real @slack/web-api client at a local stand-in
// so comment posts exercise WebClient serialization without leaving the machine.
// ORCH_TEST_SLACK_API_URL is read when the product constructs WebClient.
const realEntry = new URL(
  "../../node_modules/@slack/web-api/dist/index.js",
  import.meta.url
).href;

plugin({
  name: "orchestrate-test-slack-web-client",
  setup(build) {
    build.onResolve({ filter: /^@slack\/web-api$/ }, () => ({
      path: "slack-web-api",
      namespace: "orchestrate-test-slack",
    }));
    build.onLoad({ filter: /.*/, namespace: "orchestrate-test-slack" }, () => ({
      contents: `
          export {
            ErrorCode,
            LogLevel,
            WebClientEvent,
            retryPolicies,
            addAppMetadata,
            ChatStreamer,
          } from ${JSON.stringify(realEntry)};
          import { LogLevel, WebClient as RealWebClient } from ${JSON.stringify(realEntry)};
          const slackApiUrl = process.env.ORCH_TEST_SLACK_API_URL;
          if (!slackApiUrl) {
            throw new Error("ORCH_TEST_SLACK_API_URL is required");
          }
          export class WebClient extends RealWebClient {
            constructor(token?: string, options: Record<string, unknown> = {}) {
              super(token, {
                ...options,
                slackApiUrl,
                logLevel: LogLevel.ERROR,
                retryConfig: { retries: 0 },
              });
            }
          }
        `,
      loader: "ts",
    }));
  },
});
