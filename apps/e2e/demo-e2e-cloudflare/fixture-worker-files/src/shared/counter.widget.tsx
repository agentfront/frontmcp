import React from 'react';

export default function Counter({ output }: { output: { total: number } | null }) {
  return <b>shared counter: {output?.total}</b>;
}
