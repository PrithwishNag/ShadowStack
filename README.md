<h1><img src="docs/logo.svg" alt="ShadowStack" height="56"></h1>

**Draw an AWS architecture. Send data into it. Watch it flow.**

![ShadowStack demo: build a queue → Lambda → DynamoDB pipeline, run it, test it, then break and fix a drill](docs/demo.gif)

<sub>1-minute tour: build a pipeline, run it, test it, then a drill. Full-quality 1080p video: [docs/demo.mp4](docs/demo.mp4). How to give the demo yourself: [docs/DEMO.md](docs/DEMO.md).</sub>

Architecture diagrams are pictures. ShadowStack's are runnable. Connect an SQS queue to a Lambda to an S3 bucket, drop a message on the queue, and watch it move: the Lambda's input event, its logs and return value, and the object that lands in the bucket.

It's built for the behaviour that bites in production:

- **At-least-once delivery.** Turn on duplicate deliveries and watch 5 payments become 7 charges. Then make the handler idempotent with a conditional write and watch it drop back to 5.
- **Retries and DLQs.** A poison message is received, fails, becomes visible again after the visibility timeout, and moves to the dead-letter queue after `maxReceiveCount` attempts.
- **Lost events.** Async invocations (S3, SNS) retry twice, then the event is discarded unless you handle it.
- **Throttling and capacity.** Cap Lambda concurrency, or give two EC2 instances a flash sale, and watch the backlog, the 503s and the alarm.
- **Ordering.** A poison record blocks its Kinesis shard until the retries run out; a failing FIFO message holds up its group.
- **Limits that bite.** 40 Lambda copies against a database that allows 10 connections; then add RDS Proxy.

Everything runs **in your browser**. There's no AWS account, no backend and no API key, and nothing is deployed.

## Try it in 60 seconds

1. `npm install && npm run build && npm run preview`, then open http://127.0.0.1:4174.
2. **Templates → Web app on containers**, then **Send & run**. Requests go through Cognito and the load balancer to ECS, which reads the cache and writes to RDS.
3. Click **orders-service**. You see its handler code, every invocation with its input event, logs and output, and what it called.
4. **Drills → Lambda burst exhausts database connections**, then **Send & run**. 50 inserts are refused. Click **Apply fix** (RDS Proxy), run it again, and every order is saved.
5. **Test → Run all tests** scores the open diagram against 6 failure scenarios and tells you how to fix each one it fails.

| | |
|---|---|
| ![A web app run with the ECS service open in the inspector](docs/screenshots/run.png) | ![A drill: a Lambda burst exhausts database connections](docs/screenshots/drill.png) |
| **Run:** every service shows what happened to it, and the inspector shows code, events and logs. | **Drills:** a classic production bug, why it happens, and a one-click fix. |
| ![The test suite failing a fan-out without dead-letter queues](docs/screenshots/test.png) | ![A Step Functions order workflow in the light theme](docs/screenshots/light.png) |
| **Test:** 6 failure scenarios against your own diagram, with fixes. | **Light theme:** Step Functions retries, an alarm, SES emails. |

## Quick start

```bash
npm install
npm run dev        # http://127.0.0.1:5174
# or the production build (with the full security policy):
npm run build && npm run preview   # http://127.0.0.1:4174
```

Pick a starting point from **Templates**, click **Send & run**, then click any service to inspect it. **File** has new/import/export, share links and the AI folder; **Edit** has undo and redo (Ctrl/⌘+Z, Ctrl+Y or ⇧⌘Z), and copy, paste and duplicate for the selected service (Ctrl/⌘+C, V, D; a copy keeps its settings and code, not its connections). Deleting a service (Delete/Backspace, or the button in its panel) asks first, and can be undone. **View** has the light and dark themes and fit to screen. **Tidy up** (top right of the canvas, or View → Tidy up diagram) re-arranges a messy diagram left to right, aligned to the grid, with unconnected services in a row underneath; **Undo** puts everything back. The palette's **More** button has the other 13 services, grouped by category, and lists the ones that aren't simulated yet.

## Test suite

**Test → Run all tests** runs 6 failure scenarios against *your* diagram and test input and scores how many it survives:

| Test | What it does | Fails when |
|---|---|---|
| Happy path | your input, no faults | the run never settles (loop, endless retries) or loses data |
| Duplicate deliveries | half of all SQS/SNS/S3 deliveries arrive twice | side effects (S3 objects, DynamoDB items, messages sent) exceed the clean run |
| Poison message | one corrupt message among the normal ones | it retries forever (no DLQ), is silently dropped, or takes good messages with it |
| Flaky dependency | 20% of Lambda calls fail, 10% time out | anything is lost silently or retries repeat side effects |
| Slow dependency | every Lambda runs 8× slower | slow processing causes double processing (visibility timeout) or loss |
| Traffic spike | 10× the input at once, 3 concurrent Lambdas | API callers get 429s, or work is lost or stuck |

### Custom tests

Custom tests sit at the top of the **Test** tab. Write one with **New test** (pick faults under *When* and checks under *Then*), or let your AI assistant add one through the MCP tool `add_test` (`list_tests` / `remove_test` list and delete them). Either can edit them afterwards. Tests are saved with the diagram, so share links and exports include them. A custom test is declarative, with no code:

- **Setup:** input overrides (target, payload, count, interval), chaos percentages, and **faults** on named services: a Lambda, EC2 or ECS service that fails, times out or runs N× slower, or a service your code calls (S3, DynamoDB, SQS, RDS, ElastiCache…) that is unavailable. Each fault can be limited to a time window, a percentage of calls, or payloads containing some text.
- **Checks:** what must be true afterwards, e.g. `items in invoices == number of inputs`, `lost == 0`, `api_responses with status 5xx == 0`. The metrics are objects, items, messages_left, dlq, invocations, failures, api_responses, lost, published and rejected_writes.

A test also fails if the run never settles. The score counts custom and built-in tests together.

Each result says what broke, where, and how to fix it. **Run this one** reruns a single test; **Watch it** replays that test's run on the canvas. The AI can run the same suite through the MCP tool `run_tests`.

## Drills

The **Drills** tab has 10 drills, each a small architecture with a classic production bug: duplicate deliveries, a visibility timeout shorter than the Lambda, one bad record failing a whole batch, a poison message with no DLQ, a traffic spike on a synchronous API, async events silently dropped, an S3 trigger that writes to its own bucket, a Lambda burst exhausting database connections, a poison record blocking a Kinesis shard, and fixed servers overwhelmed by a spike. Run it, watch it break, read why, click **Apply fix**, run it again.

## Cost estimate

Every run ends with a monthly cost estimate: the run's requests, invocations, GB-seconds, writes and reads, scaled to the inputs per day you pick, with a per-service breakdown. Prices are approximate us-east-1 on-demand list prices without the free tier, storage or data transfer; check the AWS pricing pages before relying on a number.

## Export for docs

**File → Export → Replay as animated GIF** records the run (packets moving, counters updating) as a GIF you can drop into a wiki page, doc, README or post. **Diagram as SVG** saves a crisp static diagram. Both are rendered in the browser; nothing is uploaded.

## Let an AI build it (MCP)

ShadowStack ships an MCP server, so an AI assistant can build, edit and run the diagram while you watch.

```bash
npm run build          # also builds dist-mcp/shadowstack-mcp.mjs
claude mcp add shadowstack -- node "$PWD/dist-mcp/shadowstack-mcp.mjs"   # or add it to any MCP client
```

Then open ShadowStack in Chrome or Edge, click **File → Connect AI folder** and choose `~/ShadowStack` (set `SHADOWSTACK_WORKSPACE` to use another folder). Ask your assistant something like *"build an order pipeline with a DLQ, turn on 50% duplicate deliveries, run it and fix whatever breaks"*.

Tools: `get_guide`, `get_architecture`, `list_examples`, `load_example`, `new_architecture`, `add_service`, `update_service`, `remove_service`, `connect`, `disconnect`, `set_test_input`, `set_chaos`, `run`, `run_tests`, `add_test`, `list_tests`, `remove_test`.

How it stays safe: the server talks over stdio (no network port) and never runs Lambda code. It writes the architecture to the workspace folder; the app redraws it, runs the simulation in its browser sandbox and writes back a report (service summaries, failures with logs, API responses, lost events, S3 objects, DynamoDB items, cost). The page keeps `connect-src 'none'`.

## Services

| Service | Simulated behaviour |
|---|---|
| **API Gateway** | Proxy integration to Lambda: waits for `{ statusCode, body }`, returns 502 on error, 504 on timeout, 429 when throttled. Integration to SQS/SNS: fire-and-forget, returns the MessageId. |
| **SQS** | Standard or FIFO queue. Batch size, visibility timeout, `maxReceiveCount`, and a redrive to a DLQ (connect a queue to another queue). Partial batch responses (`batchItemFailures`) are supported. FIFO: ordered per message group, no duplicate deliveries, content-based deduplication for 5 minutes, and a failing message blocks its group. |
| **Lambda** | Runs **your real JavaScript handler**. Timeout, reserved concurrency and simulated run time are configurable. Async invokes retry twice, then the event is dropped. |
| **S3** | Object store with event notifications to Lambda (connect bucket → Lambda). |
| **DynamoDB** | Table with a partition key. `put` supports `ifNotExists` (a conditional write that throws `ConditionalCheckFailedException`). Connect a table to a Lambda to turn on its **stream**: INSERT / MODIFY records in order, with Kinesis-style blocking retries (3, then skipped). |
| **SNS** | Fan-out: every subscribed queue or Lambda gets its own copy. |
| **EventBridge** | A bus with one rule per target (Lambda, SQS, SNS, Step Functions, Kinesis, Firehose). Rules use event patterns: exact values, nested fields, `prefix`, `suffix`, `anything-but`, `numeric`, `exists` and `equals-ignore-case`; `{}` matches everything. Events that match no rule are counted; a non-JSON event is rejected (`MalformedDetail`). Lambda targets are async invokes, so failed events are dropped after 2 retries unless a queue sits in between. |
| **EC2 / ECS Fargate** | Run your handler like a Lambda, but with fixed capacity: instances (tasks) × workers. Requests from an API, a load balancer or a queue wait when every worker is busy, up to 5× capacity, then get 503. Billed per hour in the cost estimate. |
| **Load Balancer** | Round-robin across Lambda, EC2 and ECS targets; 502 when the target fails, 504 on timeout, 503 when overloaded. |
| **Cognito** | A user pool in front of an API Gateway or load balancer. The request body must carry a user's `token` (a stand-in for the Authorization header); otherwise 401 and your code never runs. Handlers see `requestContext.authorizer.claims.username`. |
| **Step Functions** | Runs connected Lambdas as steps in order (reorder them in the inspector), passing each output to the next step. A failing step retries with backoff (1 s, 2 s, 4 s…), then the execution fails. Started by an API, an EventBridge rule, a test input or `ctx.sfn.start`. |
| **Kinesis Data Streams** | Shards by partition key; records are processed in order, one batch per shard at a time. A failing batch is retried and blocks its shard, then is skipped and its records are lost. Record data is base64, as in AWS. |
| **Firehose** | Buffers records and writes them to S3 as one file when the buffer fills or the time runs out. |
| **RDS** | A relational store (`insert`, `update`, `select`; `id` is the primary key, duplicates are rejected) with a connection limit. Without RDS Proxy, every concurrent invocation holds a connection; past the limit, calls fail with "too many clients". |
| **ElastiCache** | Key-value cache with TTLs; hits and misses are counted. |
| **Secrets Manager** | Named secrets your code reads with `ctx.secrets.get`. Use made-up values: they travel in share links. |
| **SES** | Emails land in an outbox you can read; nothing is sent. |
| **CloudWatch Alarm** | Watches one service (errors, throttles, 5xx, messages on a queue, failed executions, lost events) and notifies an SNS topic when the threshold is crossed. |

To remove a connection, click it and press the red × on its label (or Delete).

**Connections are permissions.** A Lambda, EC2 or ECS service can only call the services it's connected to. Anything else throws `AccessDenied`, the way a missing IAM policy would.

## Writing handlers

```js
export async function handler(event, ctx) {
  for (const record of event.Records) {
    const order = JSON.parse(record.body);
    await ctx.s3.put(`invoices/${order.orderId}.json`, order);
  }
}
```

| `ctx` call | |
|---|---|
| `ctx.s3.put(key, body, { bucket? })` / `ctx.s3.get(key, { bucket? })` | |
| `ctx.dynamo.put(item, { table?, ifNotExists? })` / `ctx.dynamo.get(key, { table? })` | |
| `ctx.sqs.send(body, { queue? })` | |
| `ctx.sns.publish(message, { topic? })` | |
| `ctx.events.put({ source, "detail-type", detail }, { bus? })` | |
| `ctx.sfn.start(input, { stateMachine? })` | returns `{ executionArn }` |
| `ctx.kinesis.put(data, { partitionKey, stream? })` / `ctx.firehose.put(record, { stream? })` | |
| `ctx.rds.insert(table, row)` / `ctx.rds.update(table, id, patch)` / `ctx.rds.select(table, where?)` | `{ db? }` as the last argument |
| `ctx.cache.get(key)` / `ctx.cache.set(key, value, { ttlSec? })` / `ctx.cache.del(key)` | `get` returns `null` on a miss |
| `ctx.secrets.get(name, { store? })` | |
| `ctx.ses.send({ to, subject, body }, { identity? })` | |

The name option is only needed when the handler is connected to more than one service of that type. Events have the same shape as real AWS events (`Records[].body`, `Records[].s3.object.key`, `Records[].kinesis.data`, `event.body` for API Gateway and load balancers, and so on), so handlers port over with small changes.

## How it works

- **Discrete-event simulation** (`src/sim/engine.ts`). Every action is a task on a virtual clock. A whole run, including retries 30 seconds apart, is computed in milliseconds and then **played back** at a watchable pace. The timeline slider rewinds to any moment.
- **Deterministic chaos.** Duplicates, failures and timeouts come from a seeded random generator, so the same seed gives the same run. Separate streams keep chaos decisions stable when timing changes.
- **Sandboxed handlers** (`src/sim/workerRunner.ts`). Each Lambda runs in its own Web Worker created from a blob. Workers have no DOM access. The page's Content Security Policy, which blob workers inherit, blocks **all network access** (`connect-src 'none'`), `eval`, and loading remote scripts. A handler that hangs is killed after 3 seconds. Code from a shared link therefore can't send your data anywhere.
- **Share links** put the entire architecture (compressed) in the URL fragment. The fragment is never sent to a server.

## What's not simulated

IAM policies beyond "is it connected", VPCs and networking, Route 53, CloudFront, AppSync, MSK, OpenSearch, Glue and Athena, auto scaling, SQL beyond simple inserts, updates and equality filters, Step Functions branching (Choice, Parallel, Map), and exact AWS latencies and limits. Retry delays (async invokes, Step Functions backoff) and CloudWatch evaluation periods are compressed from minutes to seconds so you can watch them.

## Tests

```bash
npm test   # engine, all 19 services, templates, drills (broken → fixed), cost, suite and custom-test tests
```

*Not affiliated with or endorsed by Amazon Web Services. AWS service names are used descriptively.*

## Recording the demo

`docs/demo.gif`, `docs/demo.mp4` and `docs/screenshots/` are generated from the app itself. See [docs/DEMO.md](docs/DEMO.md#re-recording-the-gif-and-screenshots).

## License

MIT
