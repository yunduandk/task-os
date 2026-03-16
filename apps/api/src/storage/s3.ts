import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'node:crypto';

export type S3EnvConfig = {
  endpoint: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  bucket: string;
  forcePathStyle: boolean;
  urlTtlSeconds: number;
};

export function loadS3ConfigFromEnv(): S3EnvConfig | null {
  const endpoint = String(process.env.TASK_OS_S3_ENDPOINT ?? '').trim();
  const region = String(process.env.TASK_OS_S3_REGION ?? 'us-east-1').trim() || 'us-east-1';
  const accessKeyId = String(process.env.TASK_OS_S3_ACCESS_KEY_ID ?? '').trim();
  const secretAccessKey = String(process.env.TASK_OS_S3_SECRET_ACCESS_KEY ?? '').trim();
  const bucket = String(process.env.TASK_OS_S3_BUCKET ?? '').trim();
  const forcePathStyle = String(process.env.TASK_OS_S3_FORCE_PATH_STYLE ?? '1').trim() === '1';
  const urlTtlSecondsRaw = Number(process.env.TASK_OS_S3_URL_TTL_SECONDS ?? 900);
  const urlTtlSeconds = Number.isFinite(urlTtlSecondsRaw) ? Math.max(60, Math.min(3600, urlTtlSecondsRaw)) : 900;

  if (!endpoint || !accessKeyId || !secretAccessKey || !bucket) return null;
  return { endpoint, region, accessKeyId, secretAccessKey, bucket, forcePathStyle, urlTtlSeconds };
}

export function createS3Client(cfg: S3EnvConfig) {
  return new S3Client({
    region: cfg.region,
    endpoint: cfg.endpoint,
    forcePathStyle: cfg.forcePathStyle,
    credentials: { accessKeyId: cfg.accessKeyId, secretAccessKey: cfg.secretAccessKey }
  });
}

export function makeWorkspaceAttachmentKey(opts: { workspaceId: string; filename?: string | null }) {
  const fn = String(opts.filename ?? '').trim().slice(0, 200);
  const safe = fn.replaceAll(/[^A-Za-z0-9._-]+/g, '_') || 'upload.bin';
  return `workspaces/${opts.workspaceId}/attachments/${randomUUID()}/${safe}`;
}

export async function presignPutObject(opts: {
  client: S3Client;
  bucket: string;
  key: string;
  contentType?: string | null;
  bytes?: number | null;
  expiresIn: number;
}) {
  const cmd = new PutObjectCommand({
    Bucket: opts.bucket,
    Key: opts.key,
    ContentType: opts.contentType ?? undefined,
    ContentLength: typeof opts.bytes === 'number' ? opts.bytes : undefined
  });
  return await getSignedUrl(opts.client, cmd, { expiresIn: opts.expiresIn });
}

export async function presignGetObject(opts: {
  client: S3Client;
  bucket: string;
  key: string;
  expiresIn: number;
}) {
  const cmd = new GetObjectCommand({ Bucket: opts.bucket, Key: opts.key });
  return await getSignedUrl(opts.client, cmd, { expiresIn: opts.expiresIn });
}

export function parseS3Url(url: string): { bucket: string; key: string } | null {
  const s = String(url ?? '').trim();
  if (!s.startsWith('s3://')) return null;
  const rest = s.slice('s3://'.length);
  const idx = rest.indexOf('/');
  if (idx <= 0) return null;
  const bucket = rest.slice(0, idx);
  const key = rest.slice(idx + 1);
  if (!bucket || !key) return null;
  return { bucket, key };
}

