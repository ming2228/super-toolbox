import { FastifyInstance } from 'fastify';

export async function formatRoutes(fastify: FastifyInstance) {
  // JSON 格式化
  fastify.post('/json-format', {
    schema: {
      body: {
        type: 'object',
        properties: {
          input: { type: 'string' }
        },
        required: ['input']
      }
    }
  }, async (request, reply) => {
    const { input } = request.body as { input: string };
    try {
      const parsed = JSON.parse(input);
      return { success: true, result: JSON.stringify(parsed, null, 2) };
    } catch (e) {
      return { success: false, error: 'Invalid JSON' };
    }
  });

  // Base64 编码
  fastify.post('/base64-encode', async (request, reply) => {
    const { input } = request.body as { input: string };
    const encoded = Buffer.from(input).toString('base64');
    return { result: encoded };
  });

  // Base64 解码
  fastify.post('/base64-decode', async (request, reply) => {
    const { input } = request.body as { input: string };
    try {
      const decoded = Buffer.from(input, 'base64').toString('utf-8');
      return { success: true, result: decoded };
    } catch (e) {
      return { success: false, error: 'Invalid Base64' };
    }
  });

  // 时间戳转换
  fastify.post('/timestamp', async (request, reply) => {
    const { input } = request.body as { input: string };
    const ts = parseInt(input);
    if (isNaN(ts)) {
      return { success: false, error: 'Invalid timestamp' };
    }
    const date = new Date(ts * 1000);
    return {
      success: true,
      result: {
        iso: date.toISOString(),
        local: date.toLocaleString('zh-CN')
      }
    };
  });
}