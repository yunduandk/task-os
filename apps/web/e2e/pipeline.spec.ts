import { expect, test } from '@playwright/test';
import fs from 'node:fs/promises';
import path from 'node:path';

async function readHumanTokenAndApiBase() {
  const repoRoot = path.resolve(process.cwd(), '../..');
  const tokensPath = path.join(repoRoot, 'apps', 'api', '.dev.tokens.json');
  const raw = await fs.readFile(tokensPath, 'utf8');
  const json = JSON.parse(raw);

  const token = json?.tokens?.human as string;
  if (!token) throw new Error('Missing human token from apps/api/.dev.tokens.json');

  const apiBase = process.env.VITE_API_BASE ?? 'http://localhost:8787';
  return { token, apiBase };
}

test('UI E2E: propose -> approval -> apply -> audit traceable', async ({ page, request, baseURL }) => {
  const title = `E2E ${Date.now()}`;

  await page.goto(`${baseURL}/lists`);

  await page.getByPlaceholder('New task title').fill(title);
  await page.getByRole('button', { name: 'Add' }).click();
  await expect(page.locator('.row.taskRow', { hasText: title })).toBeVisible();

  // Select the created task and capture its id from Inspector JSON (MVP inspector = raw JSON).
  await page.locator('.row.taskRow', { hasText: title }).click();
  const insp = page.locator('aside.inspector');
  await expect(insp.getByText('Task', { exact: true })).toBeVisible();
  await expect(insp).toContainText(title);
  const idLine = await insp.getByText(/^id=/).innerText();
  const taskId = idLine.replace(/^id=/, '').trim();
  expect(taskId).toBeTruthy();

  // Deleting is high-risk => requires approval (should not soft-delete immediately).
  const row = page.locator('.row.taskRow', { hasText: title });
  await row.getByRole('button', { name: 'Delete' }).click();
  await expect(page.locator('.row.taskRow', { hasText: title })).toBeVisible();

  // Find the exact approval+changeset for this task delete (DB might have other pending approvals).
  const { token, apiBase } = await readHumanTokenAndApiBase();
  let approvalMatch: { approvalId: string; changesetId: string } | null = null;
  await expect
    .poll(
      async () => {
        const res = await request.get(`${apiBase}/approvals?decision=pending`, {
          headers: { authorization: `Bearer ${token}` }
        });
        if (!res.ok()) return 0;
        const body = await res.json();
        const rows = body?.approvals ?? [];
        for (const r of rows) {
          const ops = r?.changeset?.operations ?? [];
          if (ops.some((op: any) => op?.type === 'task.soft_delete' && op?.taskId === taskId)) {
            approvalMatch = { approvalId: r.approval.id, changesetId: r.changeset.id };
            return 1;
          }
        }
        return 0;
      },
      { timeout: 15_000 }
    )
    .toBe(1);

  if (!approvalMatch) throw new Error('Failed to locate approval for the delete changeset');
  const { changesetId } = approvalMatch;

  // Approve + apply in Approvals UI (select by changeset id).
  await page.getByRole('link', { name: 'Approvals' }).click();
  await page.getByText(`id=${changesetId}`).click();
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Approved + applied', { exact: true })).toBeVisible();

  // Verify it shows up in Trash.
  await page.getByRole('link', { name: 'Trash' }).click();
  await expect(page.getByText(title, { exact: true })).toBeVisible();

  // Verify audit chain exists and links to a changeset/actor.
  const res = await request.get(
    `${apiBase}/audit-events?resource_type=task&resource_id=${encodeURIComponent(taskId)}&limit=50`,
    { headers: { authorization: `Bearer ${token}` } }
  );
  expect(res.ok()).toBe(true);
  const body = await res.json();

  const events = body?.audit_events ?? [];
  expect(events.length).toBeGreaterThanOrEqual(2);
  expect(events.some((e: any) => e.eventType === 'task.created')).toBe(true);
  expect(events.some((e: any) => e.eventType === 'task.deleted')).toBe(true);
  expect(events.every((e: any) => e.actorType && e.actorId)).toBe(true);
  expect(events.some((e: any) => e.changesetId)).toBe(true);
});
