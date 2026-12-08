import 'reflect-metadata';

import { Type } from '@sinclair/typebox';
import { type } from 'arktype';

import { z } from '@frontmcp/lazy-zod';

import { ResourceContext, ResourceTemplate, resourceTemplate } from '../../';

// Type-level tests for paramsSchema (#1841), verified by `nx typecheck sdk`: each ts-expect-error must match a real type error.

@ResourceTemplate({ name: 'order', uriTemplate: 'orders://{id}', paramsSchema: { id: z.coerce.number() } })
class OrderTemplate extends ResourceContext<{ id: number }> {
  async execute(uri: string, params: { id: number }) {
    return { text: `${uri} ${params.id + 1}` };
  }
}

@ResourceTemplate({
  name: 'day',
  uriTemplate: 'forecast://{city}/{day}',
  paramsSchema: type({ city: 'string', day: "'today' | 'tomorrow'" }),
})
class DayTemplate extends ResourceContext {
  async execute(uri: string, params: { city: string; day: 'today' | 'tomorrow' }) {
    return { text: `${params.city} ${params.day}` };
  }
}

@ResourceTemplate({ name: 'city', uriTemplate: 'cities://{city}', paramsSchema: Type.Object({ city: Type.String() }) })
class CityTemplate extends ResourceContext {
  async execute(uri: string, params: { city: string }) {
    return { text: params.city };
  }
}

@ResourceTemplate({ name: 'plain', uriTemplate: 'plain://{id}' })
class PlainTemplate extends ResourceContext {
  async execute(uri: string, params: Record<string, string>) {
    return { text: params['id'] ?? uri };
  }
}

const functional = resourceTemplate({
  name: 'functional',
  uriTemplate: 'orders://{id}',
  paramsSchema: { id: z.coerce.number() },
})((uri, params) => {
  const id: number = params.id;
  return { contents: [{ uri, text: String(id) }] };
});

function _testWrongParams() {
  // @ts-expect-error - execute() params { city: number } do not match the TypeBox params { city: string }
  @ResourceTemplate({
    name: 'wrong',
    uriTemplate: 'cities://{city}',
    paramsSchema: Type.Object({ city: Type.String() }),
  })
  class WrongParams extends ResourceContext<{ city: number }> {
    async execute(uri: string, params: { city: number }) {
      return { text: String(params.city) };
    }
  }
  void WrongParams;
}

function _testFunctionalWrongUse() {
  resourceTemplate({ name: 'functional-wrong', uriTemplate: 'orders://{id}', paramsSchema: { id: z.coerce.number() } })(
    (uri, params) => {
      // @ts-expect-error - params.id is a number, not a string
      const id: string = params.id;
      return { contents: [{ uri, text: id }] };
    },
  );
}

void OrderTemplate;
void DayTemplate;
void CityTemplate;
void PlainTemplate;
void functional;
void _testWrongParams;
void _testFunctionalWrongUse;

describe('resource template paramsSchema types', () => {
  it('is checked by the TypeScript compiler', () => {
    expect(true).toBe(true);
  });
});
