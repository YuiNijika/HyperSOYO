import type { DependencyNode, DependencyResolver } from '@hypersoyo/contracts';
import { CircularDependencyError, DependencyResolutionError } from '@hypersoyo/contracts';
import { satisfies, valid, validRange } from 'semver';

export class DefaultDependencyResolver implements DependencyResolver {
  public resolve(nodes: readonly DependencyNode[]): string[] {
    const byName = new Map(nodes.map((node) => [node.metadata.name, node]));
    if (byName.size !== nodes.length) {
      throw new DependencyResolutionError('Duplicate plugin names in dependency graph');
    }
    const permanent = new Set<string>();
    const temporary = new Set<string>();
    const order: string[] = [];
    const stack: string[] = [];

    const visit = (name: string): void => {
      if (permanent.has(name)) {
        return;
      }
      if (temporary.has(name)) {
        const cycleStart = stack.indexOf(name);
        const cycle = [...stack.slice(cycleStart), name];
        throw new CircularDependencyError(cycle);
      }

      const node = byName.get(name);
      if (node === undefined) {
        const dependent = stack.at(-1) ?? '<unknown>';
        throw new DependencyResolutionError(
          `Missing plugin dependency: ${dependent} -> ${name}`,
          { dependent, dependency: name },
        );
      }

      temporary.add(name);
      stack.push(name);

      if (node.parent !== undefined) {
        visit(node.parent);
      }

      const dependencies = Object.entries(node.metadata.dependencies).sort(([left], [right]) =>
        left.localeCompare(right),
      );
      for (const [dependencyName, range] of dependencies) {
        const dependency = byName.get(dependencyName);
        if (dependency === undefined) {
          throw new DependencyResolutionError(
            `Missing plugin dependency: ${name} -> ${dependencyName}`,
            { dependent: name, dependency: dependencyName },
          );
        }
        this.assertVersion(name, dependencyName, dependency.metadata.version, range);
        visit(dependencyName);
      }

      stack.pop();
      temporary.delete(name);
      permanent.add(name);
      order.push(name);
    };

    for (const name of [...byName.keys()].sort()) {
      visit(name);
    }

    return order;
  }

  private assertVersion(
    dependent: string,
    dependency: string,
    version: string,
    range: string,
  ): void {
    if (valid(version) === null || validRange(range) === null) {
      throw new DependencyResolutionError(
        `Invalid semantic version: ${dependent} requires ${dependency}@${range}, installed ${version}`,
        { dependent, dependency, version, range },
      );
    }
    if (!satisfies(version, range)) {
      throw new DependencyResolutionError(
        `Incompatible plugin dependency: ${dependent} requires ${dependency}@${range}, installed ${version}`,
        { dependent, dependency, version, range },
      );
    }
  }
}
