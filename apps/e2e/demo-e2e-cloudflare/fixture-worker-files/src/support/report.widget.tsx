import React from 'react';

export default function SupportReport({ output }: { output: { total: number } | null }) {
  return <p>widget of support: {output?.total}</p>;
}
