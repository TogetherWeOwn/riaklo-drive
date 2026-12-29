// The browser check needs upload metadata, never file retention or an external bucket.
export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === '/beta/evaluation') return Response.json(1_000_000_000);
    if (!url.pathname.startsWith('/objects/')) return new Response(null, { status: 404 });
    await request.body?.cancel();
    if (request.method === 'POST' && !url.searchParams.has('uploadId')) return Response.json('fixture-upload');
    if (request.method === 'PUT' && url.searchParams.has('part')) return Response.json('fixture-part');
    if (['POST', 'PUT', 'DELETE'].includes(request.method)) return Response.json(null);
    return new Response(null, { status: 404 });
  }
};
