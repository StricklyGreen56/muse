/** AI Mix shows up only once its Cloudflare keys are set. */
export const aiMixReady = (env: NodeJS.ProcessEnv = process.env) => Boolean(env.CLOUDFLARE_ACCOUNT_ID?.trim() && env.CLOUDFLARE_AI_TOKEN?.trim());
