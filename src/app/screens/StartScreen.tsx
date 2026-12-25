/** Before the app can open: it says what is going on, and offers another try when the core did not answer. */
export type StartStep = { name: 'waiting' } | { name: 'importing' } | { name: 'failed'; reason: string | null };

/** `step` null: nothing yet, a normal start is over before anything needs saying. The region is there from the first moment, so a screen reader reads what comes into it. */
export function StartScreen({ step, onAgain }: { step: StartStep | null; onAgain: () => void }): React.JSX.Element {
  return (
    <main className="start">
      <div role="status">
        {step && (
          <section className="card empty">
            <strong>local-transcriber</strong>
            {step.name === 'failed' ? (
              <>
                <h1>The app could not start</h1>
                <p>{step.reason ?? 'The background part of the app did not answer. Try again. If that does not help, restart this computer.'}</p>
                <p className="muted">Your meetings and settings are still on this computer.</p>
                <button type="button" className="btn btn-primary" autoFocus onClick={onAgain}>Try again</button>
              </>
            ) : (
              <>
                <h1>Starting</h1>
                <p className="start-line">
                  <span className="spinner" aria-hidden="true" />
                  {step.name === 'importing' ? 'Looking for recordings and settings of an earlier version.' : 'The background part of the app is getting ready.'}
                </p>
                <p className="muted">
                  {step.name === 'importing' ? 'This is done once. With many recordings it can take a few minutes. ' : 'This can take up to half a minute. '}
                  The app then opens by itself.
                </p>
              </>
            )}
          </section>
        )}
      </div>
    </main>
  );
}
