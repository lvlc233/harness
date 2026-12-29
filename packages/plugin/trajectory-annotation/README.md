---
description: "An installable official plugin that turns original agent messages into source-grounded semantic behavior segments."
kind: "package-reference"
---

# @new-harness/trajectory-annotation

English | [中文](README.zh.md)

## Summary

Trajectory annotation is a read-side representation of what an agent does, not a summary of its final answer. It segments original record messages, then lets a selected model assign a small, shared behavioral vocabulary to consecutive ranges of those segments. Each result retains the record event sequence, original message field, exact text and half-open offsets; the source is never rewritten. The plugin registers read-only segmentation and saved-result views, an explicit record action, and an Agent tool.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations](#known-limitations)
- [Dev Note](#dev-note)

<a id="use-this-package"></a>
## Use this package

Install the local artifact using the normal plugin lifecycle:

```sh
npm run chat -- plugins install packages/plugin/trajectory-annotation
npm run chat -- plugins list --json
```

Use the same home/profile for installation and running the harness. In the hostd API, the read-only view works with both open and saved sessions (no model or token consumption):

```http
GET /api/record-views/trajectory-segments?sessionId=<id>&fromSeq=0&toSeq=25
```

Omit the seq range to inspect all committed messages. The response includes original parts indexed within each message field. Seq bounds are inclusive.

In Studio, open the target session and choose **Trace → Behavioral features (行为特征)**. Choose the inclusive event sequence range and a classification model, then start annotation. The sequence strip follows the original order; filter by label or select any segment to highlight its exact original field. Export the result as JSON. Each source is saved when its attempt completes. Failed sources retain their errors and completed segments remain available. Reopening the surface reads the saved result without calling the model; explicit retry processes only failed or unfinished sources. If the plugin is not enabled, the surface displays the read error and installation guidance.

The Studio button explicitly calls `POST /api/record-actions/trajectory-annotate?sessionId=<id>` with `fromSeq`, `toSeq`, `provider` and `model`. Read-only GET requests never call a model, including `GET /api/record-views/trajectory-annotations?sessionId=<id>` (the most recent matching saved result, or `result: null`). The action supports open and saved sessions, forwards cancellation, and returns the same source-linked result without writing the record.

For Agent-driven analysis, resume the target session and ask its agent to invoke `trajectory_annotate` with a specific range and configured model:

```json
{
  "sessionId": "<open-session-id>",
  "fromSeq": 0,
  "toSeq": 25,
  "provider": "<configured-provider>",
  "model": "<configured-model>"
}
```

The result is JSON containing the session, inclusive range, requested route, label definitions, and ordered sources. Within each source, `annotations` contains `{start, end, label, text}`; offsets are UTF-16 code units into the original field, `end` exclusive. Each source includes its status (`completed`, `failed`, or `pending`) and model attempt reports, including actual provider/model and usage when reported. Failed sources retain their errors and have no fabricated annotations.

## Understand the implementation

- Read committed `user/message`, `assistant/message` and `tool/result` events. When available, use text/reasoning blocks instead of the redundant flattened content. Tool arguments are associated with their recorded tool name and call ID; tool results carry their original call ID and known error flag. Attachments are not read.
- Break each nonempty source field into sentence-indexed parts using the platform segmenter. The classifier groups consecutive parts into behavioral units using one structured tool call. It returns indices rather than rewritten text, so the host constructs exact substrings.
- The shared vocabulary is deliberately compact: request, clarify, plan, inspect, retrieve, infer, act, observe, verify, revise, report, other. Definitions are returned in the result; these are behavioral functions, not quality judgments.
- Missing coverage, incorrect ranges, invalid labels, malformed model output and provider failure are recorded as source failures. Cancellation stops additional calls. Completed sources are not re-run and no annotations are fabricated. Results are isolated by a fingerprint of the session, range, route, original fields and classification contract, and atomically saved under the home directory `plugin-data/trajectory-annotation`. Only derived spans and labels are stored, not duplicate message text; the displayed evidence is reconstructed from the fingerprint-matched record.

## Further Exploration

| Research | Unit and representation | Relation to this plugin |
|---|---|---|
| [ACT*ONOMY](https://arxiv.org/abs/2605.13625v2) ([code and data](https://github.com/gaojie058/iab-actonomy)) | Inductively developed three-level behavior taxonomy, 120 leaf classes, automated trace analysis | Shows why a common vocabulary enables cross-agent comparison; the plugin uses a smaller, independent codebook and preserves within-message spans. |
| [Annotrace](https://arxiv.org/abs/2610.23284) | Standardizes heterogeneous traces into nested execution steps with editable annotation criteria and model assistance | Distinguishes the execution step from the annotation question; this plugin uses New Harness record fields and native sequence anchors instead of importing a second trace format. |
| [Canonical Procedural Actions](https://arxiv.org/abs/2609.24264) | Procedural function linked to event anchors and contextual evidence | Motivates auditable evidence spans. Its reported agreement is structural repeatability, not semantic accuracy. |
| [AgentPProf](https://www.cse.ust.hk/~weiwa/papers/agentprof-agenticos26.pdf) | Semantically named nested intervals for resource attribution | Shows that higher-order activity intervals serve a different purpose from local text labels. |

A common label sequence permits label distribution, transition-frequency and sequence-alignment analyses without duplicating the raw record. The integrity of source offsets establishes traceability, not the semantic accuracy of labels. Semantic evaluation compares independent human labels with model labels at matched source spans; label agreement and span-boundary agreement are separate measurements. Provider usage is recorded per source to allow cost comparison. No benchmark accuracy is claimed for the plugin's codebook.

## Model Experience

The model receives the fixed label definitions and one source field with indexed text parts and record metadata per request. The sole response tool accepts contiguous part intervals and their labels, with no execution tools exposed to the classifier. Because the classifier is invoked only through the explicit record action or annotation tool, installing the plugin or using the segmentation view makes no annotation requests. The annotation tool itself adds a tool schema to the agent context.

## Known Limitations

The Agent tool requires an open/resumed record. Studio actions and the segmentation view also support saved sessions. Both annotation paths require a configured model that supports forced tool calls. Each nonempty field is classified separately; cross-field relationships are not inferred. Boundaries cannot be inside one sentence part. Large fields are passed whole, and an over-context request fails rather than silently truncating. The selected provider receives the requested range's recorded text, reasoning and tool arguments/results when annotation is invoked explicitly. Results are bound to the exact original selection and requested route; changing the range or model creates a separate annotation. Studio results can be exported; Agent tool results are recorded as usual. Attachments are not classified.

## Dev Note

The plugin is a normal package artifact with `plugin.json`, an ESM entry, a single permissioned tool and scoped registrations on the `recordViews` and `recordActions` services. It imports no workspace package after installation. The contract test installs it in a fresh home, executes the record view and model call through native host services, verifies original offsets, checks invalid coverage, partial results and restart/retry call counts, and disables the plugin to test cleanup.
