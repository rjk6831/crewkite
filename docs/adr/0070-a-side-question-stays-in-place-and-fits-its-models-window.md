# 0070. A side question stays in place and fits its model's window

- Status: Proposed
- Date: 2026-12-05

## Context

[ADR 0050](0050-a-side-question-runs-beside-the-active-turn.md) lets a side question run beside the builder. In use it read badly. The answer posted as a full reply with a Side question chip, its Stop sat under it, and each builder message that followed pushed the question and its answer apart. A long answer took the screen the builder's work needed.

The question also read the full handoff packet, up to 96 KiB. In one run a side question to a Local model with an 8,192 token context sent 13,034 tokens, and the adapter refused it. A thread larger than a Local window could never get an answer from Local.

## Decision

- A side question shows where I asked it, at its question's place in the thread. A message I send later lands below it. Every attempt at the same question shows in that one place.
- While it runs it is one line: the provider, the model, "answering", the question cut to one line, Open on the side and Stop. Stop's accessible name carries the question. The line never covers the composer.
- While it waits on a permission ask, the line reads "waiting for your answer" and the ask shows under it, where I answer it as I would the builder's. The command line answers it with Tab and the digits.
- When it ends it collapses to one line, such as "Side question · Anthropic · large-2 · answered", and a button expands it. A refused or failed question shows its reason on the line, cut with an ellipsis to keep it one line, and in full in a title and in the expanded answer. It offers Retry on another provider. The "…" menu holds Copy, Save as note and Delete, and Delete asks before it acts. The desktop remembers which questions I expanded, by the question message, on this device. A search result that lands on a side question expands it.
- Open on the side shows the question and its answer in a Side question tab of the inspector, with Stop while it runs and a close that takes the tab away.
- Retry asks the stored question again in place: `AskChatFamily` with `retryOf` opens a new turn on the same question message. Retry offers each other connected provider once, with one model each, and the controller refuses a provider the question already ran on. A question with an attempt that ended with its answer cannot be retried. A retry reads the thread as it stands when I retry.
- `RemoveChatSideQuestion` deletes a side question that has ended: the question, every answer and line its turns wrote, their search rows, and every event that carries text or tool output from those turns. Each turn row stays, marked `removedAt`, with its start, end, stats and context readings. A running question has to be stopped first.
- The question reads a brief sized to the window its model reported. In order of priority it holds the question, the newest message in the main thread, mine or a brief CrewKite wrote for a crew role, and the newest reply, what the builder runs now, the list of changed files, the patches of files the question names, and older turns newest first at 600 characters each. Side questions never go into it. What does not fit is left to the thread tools, and the brief says so. Every part comes from stored records. No model writes a summary for it. While an `/i-compact` applies to its provider, the brief leaves out the replies [ADR 0068](0068-the-handoff-brief-says-where-each-item-came-from.md) leaves out of a handoff brief and names them in the same line. A brief CrewKite wrote for a crew role is headed with the role it went to and quoted, as a handoff brief does it. The side brief carries none of ADR 0068's other tags and quotes no reply. It changes nothing and hands nothing on, and every byte of a small window goes to the thread itself.
- The brief's room is the window less the reply floor the Local adapter enforces, the system context as measured and 512 tokens of adapter framing, at two bytes a token for Local and three for the others, and never more than the packet's 96 KiB. Local's window comes from the loaded model. An OpenAI-compatible Local server that reports none is taken at 4,096 tokens, the Local adapter's own assumption. Another provider's window comes from the newest turns on the same model that reported their context. Another provider with no reported window gets the 96 KiB bound.
- Local with no window it can read refuses the question at the command with that reason. On another provider, a question too large to fit alone is refused at the command with its token count and the room, writes no turn, and names one other connected provider whose model has room when there is one. When the question would fit without the project notes, the refusal names the notes. On Local, where the estimate is coarse and a few KiB of notes can take all of a 4,096 window by it, the opening lines and the question go alone, and the adapter's exact count decides.
- The Local adapter fails a side question that still runs over after its exact count, the same way it fails a plan slice, so the line reads refused and offers Retry.

## Why

A side question is about a moment in the thread. At that moment's place it reads as an answer to it. At the bottom it read as the newest thing the crew said, and the main work moved around it.

Collapsing on its own end keeps the main flow readable with nothing for me to do. Which questions I expanded is a view preference, so it stays on the device and stays out of the thread record.

The packet was built for handoffs, where the next provider takes over the whole thread. A side question needs the recent exchange, the running work and the files. Sizing the brief from the reported window lets the smallest Local model answer a large thread, and a provider with a large window still gets up to the packet's bound. The thread tools read anything the brief left out.

I ruled out a model-written summary of the thread for the brief. It costs a turn per question, it can be wrong, and the stored records already hold what the question needs.

Delete keeps the turn row because analytics and the allowance recorder read turns. Without the row, the allowance a question spent would drop out of the record.

## Consequences

- This record amends ADR 0050. ADR 0050 says Retry and the queue's hold after a failure read the newest turn, so a failed side question could hold the queue. Both now read the newest turn of the main thread and skip side questions, and so does the desktop when it picks the turn its Retry acts on. A failed side question never holds the queue.
- The Stop under the answer in ADR 0050 is now the Stop on the question's line and in the side tab.
- An answer still feeds later main turns through the history and the delta. Delete is how I take one out.
- The brief estimates Local at two bytes a token, so dense text such as code stays inside an 8,192 window. The other providers keep three, the estimate the slice fit check uses. The Local adapter counts with the model's tokenizer where the runtime has one, so a brief that still runs over its window reads as refused with the counts. An OpenAI-compatible server has no tokenizer, so its count is an estimate too, and its window is the 4,096 assumption when the server reports none.
- The turn record gains `removedAt`, so the command line's JSON line version moves up one. The field lives in the turn's JSON body and needs no migration.
