// Every /api/* request goes straight to the trainer Worker over a service binding.
interface Env {
  TRAINER: { fetch(req: Request): Promise<Response> };
}

export const onRequest = (ctx: { request: Request; env: Env }): Promise<Response> => ctx.env.TRAINER.fetch(ctx.request);
