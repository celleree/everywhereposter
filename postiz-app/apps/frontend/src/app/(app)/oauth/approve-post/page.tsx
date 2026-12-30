'use client';

import { useEffect, useState } from 'react';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';

type Review = {
  preview: {
    type: 'now' | 'schedule';
    date: string;
    posts: { integrationId: string; content: string; settings: Record<string, unknown> }[];
  };
  destinations: { id: string; name: string; platform: string; attachments: { id: string; path: string }[] }[];
};

function attachmentLink(path: string) {
  try {
    const url = new URL(path, window.location.origin);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}

export default function ApproveClaudePostPage() {
  const fetch = useFetch();
  const [id, setId] = useState('');
  const [review, setReview] = useState<Review>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [approved, setApproved] = useState(false);

  useEffect(() => {
    const ref = window.location.hash.slice(1);
    if (!/^[a-f0-9-]{36}$/i.test(ref)) {
      setError('Open the approval link from Claude or Grok Bot.');
      return;
    }
    let active = true;
    setId(ref);
    void (async () => {
      try {
        const response = await fetch('/oauth/claude-review/' + ref);
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (active) setReview(data);
      } catch {
        if (active) setError('This preview is unavailable. Sign in to the workspace and user account that connected this assistant, or ask it to prepare the post again.');
      }
    })();
    return () => { active = false; };
  }, [fetch]);

  const approve = async () => {
    setBusy(true);
    setError('');
    try {
      const response = await fetch('/oauth/claude-review/' + id, { method: 'POST' });
      if (!response.ok) throw new Error();
      setApproved(true);
    } catch {
      setError('Approval failed. The preview may have expired. Ask the assistant to prepare it again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto w-full max-w-[760px] p-[24px] flex flex-col gap-[16px]">
      <h1 className="text-[24px] font-[600]">Review post</h1>
      {error && <p role="alert">{error}</p>}
      {!error && !review && <p role="status">Loading preview…</p>}
      {review && (
        <>
          <p>{review.preview.type === 'now' ? 'Publish as soon as the assistant sends the approved batch.' :
            'Scheduled for ' + new Date(review.preview.date).toLocaleString() + ' in your local time (' + review.preview.date + ').'}</p>
          {review.destinations.map((destination) => {
            const post = review.preview.posts.find((post) => post.integrationId === destination.id);
            return (
              <section key={destination.id} className="rounded-[12px] border border-newBorder p-[16px] flex flex-col gap-[8px]">
                <h2 className="font-[600]">{destination.name} ({destination.platform})</h2>
                <p className="text-[12px] break-all">Account ID: {destination.id}</p>
                <p className="whitespace-pre-wrap break-words">{post?.content}</p>
                <ul className="list-disc ps-[20px]">{destination.attachments.map(({ id, path }, index) => {
                  const href = attachmentLink(path);
                  return <li key={id + index}>{href ? <a href={href} target="_blank" rel="noopener noreferrer">Open attachment {index + 1}</a> : id}</li>;
                })}</ul>
                {!!post && Object.keys(post.settings).length > 0 && (
                  <details>
                    <summary>Platform settings</summary>
                    <pre className="whitespace-pre-wrap break-all">{JSON.stringify(post.settings, null, 2)}</pre>
                  </details>
                )}
              </section>
            );
          })}
          {approved ? <p role="status">Approved. Return to the assistant and tell it to publish this batch.</p> : (
            <div>
              <button type="button" className="rounded-[8px] bg-btnPrimary text-white px-[16px] py-[10px]" disabled={busy} onClick={approve}>
                {busy ? 'Approving…' : 'Approve this batch'}
              </button>
              <p>Approval alone does not publish. Close this page without approving if anything looks wrong.</p>
            </div>
          )}
        </>
      )}
    </main>
  );
}
