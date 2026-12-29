import React from 'react';

export function Welcome({ output }: { output: { total: number } | null }) {
  return <h1>rendered on the server: {output?.total}</h1>;
}
