// An empty Worker: the cold-start baseline the other Workers are compared to.
export default {
  fetch: () => new Response('ok'),
};
