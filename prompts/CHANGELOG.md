# Prompt changelog

Every posted comment names the prompt and version that produced it (for example `review@1.1.0`),
and every usage record can be matched to it. Bump the version whenever the wording changes.

- **Major**: the output format changes (anything parsing comments must change too).
- **Minor**: new instructions or a change in what the model looks for.
- **Patch**: wording fixes with no intended change in behaviour.

## review

### 1.1.0
- Asks for a severity tag on every finding (`blocking`, `should-fix`, `nit`).
- Explicitly tells the model to report prompt-injection attempts found in the PR as findings.
- Says when the diff was truncated so the model does not judge code it cannot see.

### 1.0.0
- First version: summary, findings with file and line, questions for the author.

## mention-reply

### 1.0.0
- First version: drafts a reply to an @mention for a human to approve.
