<!-- SPDX-License-Identifier: AGPL-3.0-only -->
# Output checks and delivery review

[中文](safety.md)

[Architecture](../architecture.en.md)

## Responsibility

Detect provider templates, text tool wrappers and incomplete candidates. This module handles redaction, path checks and delivery review. Turn logic and provider routing coordinate retries.

## Interface and state

`safety-output-guard.js` implements `OutputGuard`. `delivery-review-command.js` handles `/agent_delivery` from a registered owner in a private chat with the bot. Open the draft and check its destination, the conversation and each receipt. A `delivery_unknown` part may have arrived and is ineligible for automatic resend. Select a manual resend only after confirming a part is missing. Acknowledged parts are skipped. Resending requires reliable records of the original parts.

Even with heartbeat off, `/agent_delivery` lists pending frozen replies from your private chat. Send `/agent_delivery inbox 42` with the update ID shown in the list and compare the draft with your chat. This read-only view cannot resend or clear the item.

For a held group reply, the bridge allows up to 30 seconds for verification. It can resend once from the original draft when connection failures before sending, unattempted parts or a complete sequence of group message IDs establish non-delivery. Insufficient evidence or another uncertain result leaves the decision with the owner.

`held_group_closed` keeps the draft while the group is closed. Use the available actions to confirm receipt or abandon an eligible main reply. Dependent messages wait for that reply to be resolved. Review rechecks the target, revision and in-flight state. The bridge records the action locally and retries reporting it if the engine cannot be reached.

Candidate checks and retry decisions use the current turn state supplied by the caller. Review reads durable delivery records supplied by the bridge. The bridge records the result, and the routing and turn layers record provider attempts and their outcomes.

## Dependencies and callers

Callers provide candidate and delivery structures, turn context and recorded outbound attempts. The engine candidate pipeline, tool interface and bridge delivery review use them.

## Tests and extension points

`test/public/engine-assembly.test.cjs` runs one synthetic turn through candidate checks. Template detection has no dedicated bundled tests, so add positive and negative cases when you change its rules. The engine assembly supplies the output guard. The bridge connects review decisions in `apps/bridge/bridge-delivery-review.cjs`.
