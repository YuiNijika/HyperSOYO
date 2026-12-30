import type {
  HttpFeatureOptions,
  HttpFeatureRegistry,
  HttpFeatureRequest,
  HttpFeatureResponse,
  HttpOnRequestHandler,
  HttpOnSendHandler,
  HttpResponseControl,
} from '@hypersoyo/contracts';
import { PermissionDeniedError } from '@hypersoyo/contracts';

type FeaturePhase = 'normal' | 'security';

interface RequestRegistration {
  readonly instanceId: string;
  readonly phase: FeaturePhase;
  readonly priority: number;
  readonly order: number;
  active: boolean;
  readonly handler: HttpOnRequestHandler;
}

interface SendRegistration {
  readonly instanceId: string;
  readonly phase: FeaturePhase;
  readonly priority: number;
  readonly order: number;
  active: boolean;
  readonly handler: HttpOnSendHandler;
}

/** Regular hooks cannot enter the reserved security phase or outrank it. */
const REGULAR_PRIORITY_MAX = 100;
const REGULAR_PRIORITY_MIN = -100;

function clampPriority(priority: number): number {
  return Math.max(REGULAR_PRIORITY_MIN, Math.min(REGULAR_PRIORITY_MAX, priority));
}

function sortForRequest(entries: readonly RequestRegistration[]): readonly RequestRegistration[] {
  return [...entries].sort((left, right) =>
    (left.phase === 'security' ? 0 : 1) - (right.phase === 'security' ? 0 : 1) ||
    right.priority - left.priority ||
    left.order - right.order,
  );
}

function sortForSend(entries: readonly SendRegistration[]): readonly SendRegistration[] {
  return [...entries].sort((left, right) =>
    (left.phase === 'security' ? 1 : 0) - (right.phase === 'security' ? 1 : 0) ||
    right.priority - left.priority ||
    left.order - right.order,
  );
}

export class DefaultHttpFeatures {
  private readonly requestHandlers: RequestRegistration[] = [];
  private readonly sendHandlers: SendRegistration[] = [];
  private order = 0;

  public addRequest(
    instanceId: string,
    handler: HttpOnRequestHandler,
    active = true,
    priority = 0,
    phase: FeaturePhase = 'normal',
  ): void {
    this.requestHandlers.push({
      instanceId,
      handler,
      active,
      phase,
      priority: phase === 'security' ? priority : clampPriority(priority),
      order: this.order++,
    });
  }

  public addSend(
    instanceId: string,
    handler: HttpOnSendHandler,
    active = true,
    priority = 0,
    phase: FeaturePhase = 'normal',
  ): void {
    this.sendHandlers.push({
      instanceId,
      handler,
      active,
      phase,
      priority: phase === 'security' ? priority : clampPriority(priority),
      order: this.order++,
    });
  }

  public activate(instanceId: string): void {
    for (const entry of this.requestHandlers) {
      if (entry.instanceId === instanceId) entry.active = true;
    }
    for (const entry of this.sendHandlers) {
      if (entry.instanceId === instanceId) entry.active = true;
    }
  }

  public remove(instanceId: string): void {
    for (let index = this.requestHandlers.length - 1; index >= 0; index -= 1) {
      if (this.requestHandlers[index]?.instanceId === instanceId) this.requestHandlers.splice(index, 1);
    }
    for (let index = this.sendHandlers.length - 1; index >= 0; index -= 1) {
      if (this.sendHandlers[index]?.instanceId === instanceId) this.sendHandlers.splice(index, 1);
    }
  }

  public async runRequest(request: HttpFeatureRequest): Promise<HttpFeatureResponse | undefined> {
    for (const entry of sortForRequest(this.requestHandlers.filter((item) => item.active))) {
      const response = await entry.handler(request);
      if (response !== undefined) return response;
    }
    return undefined;
  }

  public async runSend(
    request: HttpFeatureRequest,
    response: HttpResponseControl,
  ): Promise<void> {
    for (const entry of sortForSend(this.sendHandlers.filter((item) => item.active))) {
      await entry.handler(request, response);
    }
  }
}

export class BoundHttpFeatures implements HttpFeatureRegistry {
  private active: boolean;

  public constructor(
    private readonly features: DefaultHttpFeatures,
    private readonly instanceId: string,
    private readonly assertActive: () => void,
    initialActive = true,
    private readonly allowSecurityPhase = false,
    private readonly ownerName: string = instanceId,
  ) {
    this.active = initialActive;
  }

  public onRequest(handler: HttpOnRequestHandler, options?: HttpFeatureOptions): void {
    this.assertActive();
    const phase = this.resolvePhase(options);
    this.features.addRequest(this.instanceId, handler, this.active, options?.priority ?? 0, phase);
  }

  public onSend(handler: HttpOnSendHandler, options?: HttpFeatureOptions): void {
    this.assertActive();
    const phase = this.resolvePhase(options);
    this.features.addSend(this.instanceId, handler, this.active, options?.priority ?? 0, phase);
  }

  public activate(): void {
    this.features.activate(this.instanceId);
    this.active = true;
  }

  public dispose(): void {
    this.features.remove(this.instanceId);
  }

  private resolvePhase(options?: HttpFeatureOptions): FeaturePhase {
    if (options?.phase !== 'security') return 'normal';
    if (!this.allowSecurityPhase) {
      throw new PermissionDeniedError(this.ownerName, 'http.security');
    }
    return 'security';
  }
}
