import type { HyperPlugin, PluginContext } from '@hypersoyo/contracts';

export default class ExamplePlugin implements HyperPlugin {
  public async register(context: PluginContext): Promise<void> {
    context.logger.info('Example Plugin Registered');
    await context.routes.register([
      {
        method: 'GET',
        url: '/hello',
        handler: async () => ({
          code: 200,
          message: 'Hello HyperSOYO',
          data: { framework: 'HyperSOYO' },
        }),
      },
    ]);
  }
}
