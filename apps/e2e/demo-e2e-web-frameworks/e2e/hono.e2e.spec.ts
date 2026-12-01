/** Hono: the whole app answers through `app.request()`, Hono's own router included. */
import { app } from '../src/hono/app';
import { describeRecipe } from './helpers/recipe-checks';

describeRecipe('Hono', async (request) => app.request(request));
