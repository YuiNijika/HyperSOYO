import type {
  HttpFeatureRegistry,
  HttpFeatureRequest,
  HttpFeatureResponse,
  HttpOnRequestHandler,
  HttpOnSendHandler,
  HttpResponseControl,
} from '@hypersoyo/contracts';

interface OwnerFeatures {
  active: boolean;
  readonly request: Set<HttpOnRequestHandler>;
  readonly send: Set<HttpOnSendHandler>;
}

export class DefaultHttpFeatures {
  private readonly owners = new Map<string, OwnerFeatures>();

  public addRequest(instanceId: string, handler: HttpOnRequestHandler, active = true): void {
    this.get(instanceId, active).request.add(handler);
  }

  public addSend(instanceId: string, handler: HttpOnSendHandler, active = true): void {
    this.get(instanceId, active).send.add(handler);
  }

  public activate(instanceId: string): void {
    const entry = this.owners.get(instanceId);
    if (entry !== undefined) entry.active = true;
  }

  public remove(instanceId: string): void {
    this.owners.delete(instanceId);
  }

  public async runRequest(request: HttpFeatureRequest): Promise<HttpFeatureResponse | undefined> {
    for (const entry of Array.from(this.owners.values())) {
      if (!entry.active) continue;
      for (const handler of Array.from(entry.request)) {
        const response = await handler(request);
        if (response !== undefined) return response;
      }
    }
    return undefined;
  }

  public async runSend(
    request: HttpFeatureRequest,
    response: HttpResponseControl,
  ): Promise<void> {
    for (const entry of Array.from(this.owners.values())) {
      if (!entry.active) continue;
      for (const handler of Array.from(entry.send)) {
        await handler(request, response);
      }
    }
  }

  private get(instanceId: string, active: boolean): OwnerFeatures {
    const existing = this.owners.get(instanceId);
    if (existing !== undefined) return existing;
    const created: OwnerFeatures = { active, request: new Set(), send: new Set() };
    this.owners.set(instanceId, created);
    return created;
  }
}

export class BoundHttpFeatures implements HttpFeatureRegistry {
  private active: boolean;

  public constructor(
    private readonly features: DefaultHttpFeatures,
    private readonly instanceId: string,
    private readonly assertActive: () => void,
    initialActive = true,
  ) {
    this.active = initialActive;
  }

  public onRequest(handler: HttpOnRequestHandler): void {
    this.assertActive();
    this.features.addRequest(this.instanceId, handler, this.active);
  }

  public onSend(handler: HttpOnSendHandler): void {
    this.assertActive();
    this.features.addSend(this.instanceId, handler, this.active);
  }

  public activate(): void {
    this.features.activate(this.instanceId);
    this.active = true;
  }

  public dispose(): void {
    this.features.remove(this.instanceId);
  }
}
