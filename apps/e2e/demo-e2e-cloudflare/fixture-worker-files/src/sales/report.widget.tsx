import React from 'react';

export default function SalesReport({ output }: { output: { total: number } | null }) {
  return <p>widget of sales: {output?.total}</p>;
}
