---
name: build-guardrails
description: "Use when writing, changing, reviewing or refactoring code for a ticket. Settle what the ticket means before coding, build the least that meets it, keep the diff tied to the ticket, and turn each goal into a check a test or command can show. Skip for a one-line or obvious edit, where judgement is enough."
argument-hint: "The ticket, the change in hand, or the diff to review"
---

# Build Guardrails

How to change code, not what to change. The ticket and its acceptance criteria say what. These four habits keep the change small, readable and provable.

## 1. Settle the meaning first

- Write down what you are assuming before you code.
- If the ticket reads two ways, say which reading you took, or ask. Never pick one quietly.
- If a much smaller solution exists, say so before you build the larger one.
- If something is unclear and a wrong guess costs a rework, stop and ask the team lead.

## 2. Build the least that meets the ticket

- No feature, setting or extension point the ticket did not ask for.
- No abstraction layer for something used once.
- No handling for a case that cannot happen.
- If the change is far larger than the problem, cut it down before you hand it in.

## 3. Keep the diff to the task

- Match the file's existing style, even where you would write it differently.
- Do not reformat, rename or tidy code beside your change.
- Remove only what your own change left unused: imports, variables, helpers.
- Dead code that was already there goes in your report, not in your diff: the file, the name, and how you checked that nothing uses it.
- Every changed line must trace to an acceptance criterion. If one does not, revert it.

## 4. Turn the task into checks first

- Restate each goal as something a test or command can show: a failing test that then passes, or a command whose output changes.
- For work in several steps, list the steps with the check for each.
- Clear checks let you work without asking. A vague goal stalls, so sharpen it or ask.
- Run each check and read its result before you claim the step is done.

## Balance

For a trivial change, use judgement and skip the routine. The aim is less rework and a diff the reviewer can read in one pass, not ceremony.
