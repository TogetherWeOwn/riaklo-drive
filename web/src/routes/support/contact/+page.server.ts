import { loadSupportForm, submitSupport } from '#lib/server/support.ts';
import type { Actions, PageServerLoad } from './$types';

export const load: PageServerLoad = loadSupportForm;
export const actions: Actions = { default: (event) => submitSupport(event, 'contact') };
