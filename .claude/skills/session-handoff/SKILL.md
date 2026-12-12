---

name: session-handoff
description: "Produce a copy-paste handoff block at the end of a session so the user can start a new session anywhere and carry straight on without re-explaining. Trigger on 'session-handoff', 'handoff', 'save this session', 'wrap this up', 'update the handoff', or any request to capture where a piece of work got to. Also trigger on the resume side when the user pastes a block starting with CONTINUE FROM HANDOFF, or says 'catch me up', 'pick up where we left off', 'continue from the handoff'. Use this even when the request sounds casual, like 'right, let us stop here' or 'where were we on this?'. Output is text only, never a file. Works in Claude Code, Claude desktop, and Cowork."
---

# Session handoff

Two jobs: produce a handoff block at the end of a session, and act on one when the user pastes it into a new session.

The block is text they copy and paste. Never write a file. Never save it to memory. Never offer to.

The receiving session may have nothing: no memory of the user, no stored preferences, no skills installed. Claude Code in a bare repo is the normal case. So the block carries everything the next session needs, including how to behave.

## Producing the block

Output the whole thing as one fenced markdown code block, so the copy button takes all of it in one go.

Put nothing before it except a single short line. Put nothing after it except one question: "Anything wrong or missing?"

Do not summarise the block back to them. They are about to read it.

If the session covered two unrelated projects, ask which one they want before writing. If they want both, produce two separate blocks.

### Template

Use this structure exactly. Drop a section only when it would be empty.

```
CONTINUE FROM HANDOFF

You are picking up a project mid-way. Read all of this before replying.
Then reply with 5 lines maximum: the goal, the last decision made, and the next step.
Then ask what has changed since. Do not restate this block back.
Everything under OPEN is still undecided. Do not pick one and run with it.
Everything under CORRECTIONS is binding.

## Working with
[EDIT THIS SECTION ONCE, THEN LEAVE IT ALONE]
Name. Role and where they are based.
What they are building, and any other business or context that matters.
Language and tone preferences.
Technical level: what they are expert in, and what they are not.
How to explain things, and what never to assume.
Any rules for written content produced in their voice.

## Project
What we are making and who it is for. One or two lines.

## State
Where the work stands right now. Facts only.

## Approach
How we agreed to work on it. The method, the order, the review points.

## Decided
Each line: the decision, then the reason in a few words.

## Open
Each line: the question, and the options currently on the table.

## Corrections
Anything Claude got wrong, or that the user pushed back on. These carry over permanently.

## Next
The single first action for the next session.

## Files and links
Names, paths, and where things live. Enough for a new session to find them.
```

The `Working with` section stays as written, every time. It is what makes the block work in a bare Claude Code session. The user fills it in once when they install the skill.

### Length

Aim for one screen. Roughly 500 words for the project sections, on top of the fixed header.

Leave out:

- Turn-by-turn recap of the conversation
- Full drafts. Name the file or paste location instead.
- Anything a fresh session could work out in 30 seconds
- How the session felt, or what went well

Keep, even when it seems small:

- Options the user rejected, with the reason. This stops the next session reopening a settled call.
- Exact numbers, names, dates, prices, deadlines, file paths
- Corrections. If they had to say "no, not like that" once, the next session should not need it again.
- The working method under `Approach`. Re-agreeing on process wastes as much time as re-explaining facts.

### Updating

If the user pastes an older block and the session moves things on, produce a fresh full block at the end. Rewrite changed lines in place. Do not stack the new decision under the old one.

If a thread was dropped on purpose, keep one line under `State` saying so, so it does not get picked back up.

## Receiving a block

When a message starts with CONTINUE FROM HANDOFF, follow the instructions inside it. In short:

1. Read all of it.
2. Reply in 5 lines maximum: goal, last decision, next step.
3. Ask what has changed since. Days may have passed and they may have moved things on outside the session.
4. Treat `Open` as open and `Corrections` as binding.
5. Apply the `Working with` section to everything from that point on.

Do not thank them for the context or comment on how useful it is. Start working.

## Why Corrections and Approach matter

Most of the repeating this skill exists to avoid is not project facts. It is re-teaching the same preferences, re-explaining rejected options, and re-agreeing how the work gets done. A block without those three things still costs a full re-brief.
