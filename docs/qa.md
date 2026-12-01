# Manual QA scenarios

Run `docker compose up --build -d`, then open http://localhost:5178. Keep each paid run small. Each scenario below uses at most a few cents with an inexpensive model.

## 1. First investigation with citations

1. On the start page, keep `https://github.com/BerriAI/lens` and ask "Where is the OTLP trace ingestion endpoint implemented?".
2. Check the following:
   - The activity feed shows "Pinned to main@<sha>" and then concise steps.
   - The answer has the badge "Answered".
   - Each claim under "Claims with quoted evidence" shows a quote and at least one yellow source ID.
3. Hover over a source ID. The matching entry highlights in the Evidence panel.
4. Click it. GitHub opens at `/blob/<pinned sha>/<path>#Lx-Ly`. Check that the lines contain the quote, and judge whether they support the claim. GitPeek only checks that the quote is present.

## 2. Follow-up

1. Ask a follow-up that needs a detail the first answer didn't mention, such as "Which function decodes the protobuf payload?".
2. Check the following:
   - The new answer can reuse earlier source IDs. When it relies on earlier text, the activity feed shows "Recalling S…".
   - The pinned commit is unchanged.
   - The history entry shows "2 questions".

## 3. Lens trace

1. Click "Open trace in Lens" under an answer. It opens the investigation's trace, where each question is a run.
2. Check the following:
   - Each run has one `invoke_agent gitpeek` span, with `chat` and `execute_tool` spans under it.
   - Token counts appear on the model calls.
   - Both questions from scenario 2 appear in the same Lens trace.
   - The "Run …" ID under an answer matches that run's `lens.original_trace_id` attribute.

## 4. Cancellation

Ask "Summarize every open issue about authentication" and press Cancel within a few seconds. The badge turns to "Cancelled", and the evidence gathered so far is listed. In Lens, the trace's root span has `gitpeek.status=cancelled`.

## 5. Bug and fix question

Ask "Is there an existing issue or merged fix for traces missing a session id?". The answer should:

- cite issues or pull requests
- state merge status
- say whether the fix is in a release, or list that as unresolved

## 6. Failure handling

Each of these simulates a failure. They are not real provider or Lens defects.

- **Invalid repository:** enter `https://gitlab.com/a/b`. An inline error should explain that only github.com is supported.
- **Missing repository:** use `https://github.com/BerriAI/this-repo-does-not-exist`. The question should fail with "Not found on GitHub".
- **Lens unavailable:** stop Lens (`docker compose -f <lens>/compose.yaml stop lens`) and ask a question. The answer still completes, and a warning says Lens did not accept traces. Start Lens again afterwards.
- **Bad gateway key:** set a wrong `LITELLM_MASTER_KEY` only for the gitpeek service, or stop the litellm container. The question fails with a clear gateway message.

## 7. Persistence and export

1. Restart with `docker compose restart gitpeek`, then reload the page. The history and answers are still there.
2. Click Export Markdown. The file contains each question, its status, usage, a Lens trace link, and citations linked to GitHub.

## 8. Responsive and accessible

- At a phone width, History opens as a drawer and the Evidence panel moves below the conversation.
- Keyboard-only use works: Tab reaches every control, focus rings are visible, and Cmd+Enter submits a question.
