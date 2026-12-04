import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ platform }) => json({
  status: 'ok',
  app: platform?.env.APP_NAME,
  revision: platform?.env.GIT_SHA
});
