---
name: using-project-memory
description: How to use this project's memory from earlier sessions (relate-coding-memory tools). Use when the task touches code or decisions earlier sessions may have worked on, when asked what was decided or why, before re-investigating how something works, or when memory and code seem to disagree.
---

# Using project memory

Earlier sessions on this project left memory: decisions, conventions, gotchas,
facts about the system, and how things are run here (what the environment
needs, the commands that worked). Each item has an id like #12. Some of it
reaches you on its own: what holds for the whole project when the session
starts, and the items that apply to a file when you open it. The tools find the
rest. What earlier sessions changed is not in memory: the repository's history
has that.

## When to look

- **Before re-investigating.** If the question is how something works, why it is
  the way it is, or whether it was tried before, run `search` first. One call is
  cheaper than reading five files.
- **Before changing a file.** `decisions` with `file` lists the rules that apply
  to it, including ones scoped to functions defined in it or to paths it used to
  have.
- **When asked what was decided.** `decisions` without a file gives everything
  that currently holds for the project.
- **Before working out how to run something.** The commands and requirements
  under "Running things here" were seen to work. Try them first. What is known
  about a command also arrives by itself just before you run it, and what is
  known about an error just after a call fails with it.

Search with the words the code or the user would use: names of functions,
files, errors, settings. Then read the few results that matter with `get`.

## How far to trust it

Memory is evidence, not truth. The code in front of you wins.

- Items under "What currently holds" were true when recorded and have not been
  replaced. Check anything you are about to rely on against the code.
- **DISPUTED by #id** means a later memory contradicts it. Read both with `get`
  and check the code before choosing.
- **NOT IN THE CODE NOW** means the lines it rests on are gone from this
  checkout: reverted, rewritten, or on another branch. It says how the code was.
  It is a starting point if the same problem returns, not a description of now.

## Following a decision

- `why` gives the reasoning: the rationale, the request it came from, the code it
  applies to, and what supports or contradicts it.
- `history` gives the chain of versions that replaced one another, oldest first,
  with the reason for each replacement. Use it when the current rule looks odd:
  the reason is usually in what it replaced.

## Writing to memory

What a turn that edited files learned is recorded automatically when it ends.
Do not save routine findings yourself.

- `remember` only when the user asks you to remember something or states a
  lasting rule. If it changes an earlier decision, pass that decision's id as
  `supersedes`.
- `retract` when the code or the user shows a memory is wrong. Give the reason;
  the item stays in history. The user may be asked to confirm.
