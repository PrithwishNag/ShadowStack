# Demoing ShadowStack

There are three ways to show it, from least to most effort:

1. **Post the recording.** [`demo.mp4`](demo.mp4) is a 1-minute 1080p tour with captions and no audio: build a queue → Lambda → DynamoDB pipeline by hand, run it, run the test suite on it, then break and fix a drill. `npm run demo:record` also writes a 4K copy, `demo-4k.mp4` (not committed). [`demo.gif`](demo.gif) is the same tour for a README or wiki.
2. **Show it live**, using the 3-minute script below.
3. **Let an AI build it live** over MCP. This one gets the reaction.

Before any demo, open it once and check it works: `npm install && npm run build && npm run preview`, then go to http://127.0.0.1:4174. Use the made-up names in the templates. A share link carries the whole diagram, including its code and secrets, so never put a real system into one.

## 1. The 3-minute live demo

| Time | Do                                                                 | Say                                                                                                                                                          |
| ---- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0:00 | Open the app on the default _Order pipeline_.                      | "Architecture diagrams are pictures. This one runs. No AWS account, nothing deployed, all in the browser."                                                   |
| 0:15 | **Templates → Web app on containers**, **Send & run**.             | "Eight signed-in users place orders. Cognito checks the token, the load balancer spreads requests over two ECS tasks, they read the cache and write to RDS." |
| 0:40 | Drag the timeline back, then play it at 1×.                        | "The whole run is simulated up front on a virtual clock, so I can rewind to any moment."                                                                     |
| 0:55 | Click **orders-service**. Expand an invocation.                    | "That's the real handler code. Here's the event it got, its logs, and every call it made."                                                                   |
| 1:15 | Set **How many** to 100 and **Every (ms)** to 0. **Send & run**.   | "Now a flash sale. Workers fill up, requests queue, then the load balancer returns 503 and the alarm pages on-call."                                         |
| 1:40 | **Drills → At-least-once delivery charges twice**, **Send & run**. | "Classic bug. SQS delivers at least once. 5 payments, 7 charges."                                                                                            |
| 2:00 | Read the _Why_, click **Apply fix**, **Send & run**.               | "Make the handler idempotent with a conditional write. Duplicates are skipped: 5 charges."                                                                   |
| 2:20 | **Test → Run all tests**, then **Skip to results**.                | "Six failure scenarios against whatever diagram is open. Each failure says where it broke and how to fix it."                                                |
| 2:45 | **File → Export → Replay as animated GIF**.                        | "And it exports the run as a GIF for your design doc."                                                                                                       |

Short on time? Cut to 0:15, 0:55, 1:40, 2:00 and 2:20.

## 2. The AI demo (MCP)

The MCP server lets an AI assistant build and run the diagram while the audience watches it appear. Use **your own** Claude account (Claude Desktop or Claude Code). The server is local, talks over stdio and opens no network port.

**One-time setup**

```bash
npm run build      # also builds dist-mcp/shadowstack-mcp.mjs
```

- Claude Code: `claude mcp add shadowstack -- node "$PWD/dist-mcp/shadowstack-mcp.mjs"`
- Claude Desktop: add this to `claude_desktop_config.json` (Settings → Developer → Edit Config), then restart it:

  ```json
  {
    "mcpServers": {
      "shadowstack": { "command": "node", "args": ["/absolute/path/to/shadowstack/dist-mcp/shadowstack-mcp.mjs"] }
    }
  }
  ```

**On stage**

1. Put the app and the chat side by side. The app needs Chrome or Edge.
2. In the app, click **File → Connect AI folder** and pick `~/ShadowStack`.
3. Ask:

   > Build an order pipeline: an API that puts orders on a queue, a Lambda that charges the card and writes to DynamoDB. Turn on 50% duplicate deliveries, run it, and fix whatever breaks. Then run the test suite and fix what fails.

4. The services appear one by one and the run plays. The AI reads the run report (duplicate charges, failures with logs), edits the handler or adds a DLQ, and runs it again.

The AI never runs code itself. It edits the architecture file, and the app runs the simulation in its sandbox and writes back a report.

Good follow-ups: _"add a CloudWatch alarm on the DLQ that emails on-call"_, _"what would this cost at 100k orders a day?"_, _"add a test that DynamoDB is down for 2 seconds and no order is lost"_.

## 3. A LinkedIn post

Attach `demo-4k.mp4` (or `demo.mp4`), which LinkedIn plays muted with the captions burned in. Keep the text short and lead with the problem:

> Architecture diagrams are pictures. I wanted mine to run.
>
> ShadowStack simulates an AWS architecture in the browser: SQS, Lambda, DynamoDB, ECS, RDS, Kinesis, Step Functions and 12 more. Send data in, watch it flow, then break it on purpose: duplicate deliveries, poison messages, traffic spikes, exhausted DB connections.
>
> No AWS account. Nothing deployed. An AI can build and fix the diagram over MCP.
>
> [link]

To record your own cut instead (with your voice, say), use macOS **Cmd+Shift+5 → Record Selected Portion** around the browser window, at 1440×900 if you can. Follow the live script above.

## Re-recording the GIF and screenshots

Both scripts drive the app in headless Chrome against the preview server. You need Google Chrome and ffmpeg (`brew install ffmpeg`).

```bash
npm run build && npm run preview          # terminal 1
npm i --no-save puppeteer-core            # terminal 2, once
npm run demo:record                       # docs/demo-4k.mp4, demo.mp4 (1080p), demo.gif (~2 min)
npm run demo:screenshots                  # docs/screenshots/*.png
```

The story, captions and pacing are in [`scripts/record-demo.mjs`](../scripts/record-demo.mjs). Set `CHROME` if Chrome isn't in `/Applications`, or `DEMO_URL` to record a different address.
