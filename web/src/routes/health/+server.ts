import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = ({ locals }) => json({
  status: 'ok',
  app: locals.env.APP_NAME,
  revision: locals.env.GIT_SHA
});
