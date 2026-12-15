# Impact Scoring Worker

Scores event groups by impact and keeps the score of groups that keep occurring.

## Messages

The worker consumes the priority queue `cron-tasks/impact-scoring`. hawk.registry
declares the queue and binds it to the `cron-tasks` exchange with the routing key
`cron-tasks/impact-scoring`. Waiting messages are delivered by priority: a new
event's request first, then scheduled requests, then ticks.

| Message | Publisher | Priority | Payload |
| --- | --- | --- | --- |
| `score-event` | Grouper, after it saves a new event | 2 | `{ "type": "score-event", "projectId": "<project id>", "eventId": "<event id>", "runAt": 0 }` |
| `score-event` | This worker, for each event a tick selects | 1 | `{ "type": "score-event", "projectId": "<project id>", "eventId": "<event id>", "runAt": "<scan start in milliseconds>" }` |
| `scan-events` | cron-manager | 0 | `{ "type": "scan-events" }` |

`projectId` and `eventId` are 24-character hex ObjectID strings. A `scan-events`
tick selects the events whose last occurrence lies within
`IMPACT_SCORING_ACTIVE_HOURS` and queues one `score-event` request per event.
Only a `score-event` request computes and applies the score.

## Environment Variables

- `IMPACT_SCORING_ACTIVE_HOURS` - Hours since the last occurrence for an event to be scheduled (default: 5)
- `IMPACT_SCORING_SCAN_BATCH_SIZE` - Events selected per batch during a tick (default: 50)
- `IMPACT_SCORING_PROJECT_CONCURRENCY` - Projects scanned at once (default: 4)

## Usage

Add the tick to hawk.cron-manager with the routing key `cron-tasks/impact-scoring`
and the payload:
```json
{
  "type": "scan-events"
}
```
