/**
 * Files posted in Discord have signed links that stop working after about a day.
 * The bot keeps the plain link (so history, playlists and the audio cache always see
 * the same address) and asks Discord for a freshly signed one when it needs the audio.
 */
const HOSTS = new Set(['cdn.discordapp.com', 'media.discordapp.net']);
const REFRESH_URL = 'https://discord.com/api/v10/attachments/refresh-urls';
const EXPIRY_MARGIN_MS = 10 * 60 * 1000;
const REFRESH_TIMEOUT_MS = 10_000;

const signedUrls = new Map<string, string>();

const parse = (url: string) => {
  try {
    const parsed = new URL(url);
    return HOSTS.has(parsed.hostname) && /^\/(ephemeral-)?attachments\//.test(parsed.pathname) ? parsed : null;
  } catch {
    return null;
  }
};

export const isDiscordAttachment = (url: string) => parse(url) !== null;

/** The attachment's permanent address, without the signature that expires. */
export const plainAttachmentUrl = (url: string) => {
  const parsed = parse(url);
  return parsed ? `https://cdn.discordapp.com${parsed.pathname}` : url;
};

const isFresh = (url: string) => {
  const expires = parseInt(new URL(url).searchParams.get('ex') ?? '', 16) * 1000;
  return Number.isFinite(expires) && expires > Date.now() + EXPIRY_MARGIN_MS;
};

/** A link to the attachment that works right now. */
export const signedAttachmentUrl = async (url: string): Promise<string> => {
  if (!isDiscordAttachment(url)) {
    return url;
  }

  const plain = plainAttachmentUrl(url);
  if (isFresh(url)) {
    signedUrls.set(plain, url);
    return url;
  }

  const known = signedUrls.get(plain);
  if (known && isFresh(known)) {
    return known;
  }

  signedUrls.delete(plain);
  const response = await fetch(REFRESH_URL, {
    method: 'POST',
    headers: {'Content-Type': 'application/json', Authorization: `Bot ${process.env.DISCORD_TOKEN?.trim() ?? ''}`},
    body: JSON.stringify({attachment_urls: [plain]}),
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  });
  if (!response.ok) {
    throw new Error(`Discord could not refresh a file link (HTTP ${response.status}).`);
  }

  const {refreshed_urls: refreshed} = await response.json() as {refreshed_urls?: Array<{refreshed?: string}>};
  const signed = refreshed?.[0]?.refreshed;
  if (!signed || !isDiscordAttachment(signed)) {
    throw new Error('Discord did not return a fresh file link.');
  }

  signedUrls.set(plain, signed);
  return signed;
};
