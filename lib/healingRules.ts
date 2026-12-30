import {
  CityRegistry,
  instance as cityRegistryInstance,
} from '@civ-clone/core-city/CityRegistry';
import {
  LandMassRegistry,
  instance as landMassRegistryInstance,
} from '@civ-clone/core-world/LandMassRegistry';
import {
  RuleRegistry,
  instance as ruleRegistryInstance,
} from '@civ-clone/core-rule/RuleRegistry';
import {
  UnitImprovementRegistry,
  instance as unitImprovementRegistryInstance,
} from '@civ-clone/core-unit-improvement/UnitImprovementRegistry';
import {
  UnitRegistry,
  instance as unitRegistryInstance,
} from '@civ-clone/core-unit/UnitRegistry';
import Action from '@civ-clone/core-unit/Action';
import City from '@civ-clone/core-city/City';
import Criterion from '@civ-clone/core-rule/Criterion';
import Description from '@civ-clone/core-rule/Description';
import Effect from '@civ-clone/core-rule/Effect';
import High from '@civ-clone/core-rule/Priorities/High';
import Moved from '@civ-clone/core-unit/Rules/Moved';
import MovedThisTurn from './MovedThisTurn';
import Player from '@civ-clone/core-player/Player';
import Tile from '@civ-clone/core-world/Tile';
import TurnStart from '@civ-clone/core-player/Rules/TurnStart';
import Unit from '@civ-clone/core-unit/Unit';
import UnitImprovement from '@civ-clone/core-unit-improvement/UnitImprovement';
import { promotionHealingSteps } from '@civ-clone/core-unit-promotion/effects';

export interface HealingDependencies {
  cityRegistry?: CityRegistry;
  landMassRegistry?: LandMassRegistry;
  ruleRegistry?: RuleRegistry;
  unitImprovementRegistry?: UnitImprovementRegistry;
  unitRegistry?: UnitRegistry;
}

/** A bonus for resting near one of the player's own cities. */
export interface NearCityBonus {
  /** How far from the city, at most (0 is in it). */
  distance: number;
  /** The units it applies to: all, without. */
  appliesTo?: (unit: Unit) => boolean;
  /** The steps it adds, given the city. */
  steps: (unit: Unit, city: City) => number;
}

/** Damage that units which moved take each turn, never enough to destroy them. */
export interface Decay {
  /** The units, on the square they are on, that take it. */
  appliesTo: (unit: Unit) => boolean;
  /** The steps of damage a turn. */
  steps: number;
}

export interface HealingOptions {
  /** The rules' ids are `<prefix>:unit/moved/healing` and `<prefix>:player/turn-start/heal-units`. Unnamed without. */
  prefix?: string;
  /** A step heals the unit's maximum hit points over this, truncated. With neither this nor `hitPointsPerStep`, a step is nothing. */
  stepsPerMaximum?: number;
  /** A step heals this many hit points, whatever the unit's maximum. `stepsPerMaximum` isn't read with it. */
  hitPointsPerStep?: number;
  /** The steps a unit heals for resting where it is, before any bonus. */
  restSteps: (unit: Unit) => number;
  /** A bonus for resting near (or in) the nearest of the player's own cities on the same land mass. */
  nearCity?: NearCityBonus;
  /** What the steps are multiplied by in one of the player's own cities. */
  inCityMultiplier: number;
  /** Whether the unit heals fully where it is: `city` is the player's own city it is in, if any. */
  fullHeal?: (unit: Unit, city: City | null) => boolean;
  /** Damage for units that moved and so don't heal. */
  decay?: Decay;
  /** Whether a `Moved` action counts as moving: by default, when it is to another square (attacks included). */
  countsAsMove?: (unit: Unit, action: Action) => boolean;
  /** How far apart two squares are, for `nearCity`: `Tile.distanceFrom` by default. */
  distance?: (from: Tile, to: Tile) => number;
}

/** `Tile.distanceFrom`, the world's own measure. */
export const tileDistance = (from: Tile, to: Tile): number =>
  from.distanceFrom(to);

/** How many hit points a step is, for a unit with `maximum`: none if the options say neither. */
export const stepHitPoints = (
  maximum: number,
  {
    hitPointsPerStep,
    stepsPerMaximum,
  }: Pick<HealingOptions, 'hitPointsPerStep' | 'stepsPerMaximum'>
): number =>
  hitPointsPerStep ??
  (stepsPerMaximum === undefined ? 0 : Math.trunc(maximum / stepsPerMaximum));

/** Whether `unit` has `Improvement`. */
const hasImprovement = (
  unitImprovementRegistry: UnitImprovementRegistry,
  unit: Unit,
  Improvement: typeof UnitImprovement
): boolean =>
  unitImprovementRegistry
    .getByUnit(unit)
    .some(
      (unitImprovement: UnitImprovement): boolean =>
        unitImprovement instanceof Improvement
    );

/**
 * The player's own city nearest `unit` on its land mass, and how far it is: the city it is in at distance 0, and none
 *  for a unit on a square with no land mass (at sea) unless it is in a city. The first of equally near cities.
 */
export const nearestOwnCity = (
  cityRegistry: CityRegistry,
  landMassRegistry: LandMassRegistry,
  unit: Unit,
  distance: (from: Tile, to: Tile) => number = tileDistance
): [City, number] | null => {
  const tile = unit.tile(),
    city = cityRegistry.getByTile(tile);

  if (city !== null && city.player() === unit.player()) {
    return [city, 0];
  }

  const landMass = landMassRegistry.getByTile(tile);

  if (landMass === null) {
    return null;
  }

  let nearest: [City, number] | null = null;

  cityRegistry
    .getByPlayer(unit.player())
    .filter((candidate: City): boolean => landMass.hasTile(candidate.tile()))
    .forEach((candidate: City): void => {
      const away = distance(tile, candidate.tile());

      if (nearest === null || away < nearest[1]) {
        nearest = [candidate, away];
      }
    });

  return nearest;
};

/**
 * How much damage `unit`, having rested, heals at the start of its player's turn (OpenCiv2, `civ_heal_units`):
 *
 * 1. `restSteps`, plus the `nearCity` bonus within its distance of the nearest own city on the same land mass;
 * 2. times `inCityMultiplier` in one of the player's own cities;
 * 2a. plus the steps its promotions add (core-unit-promotion's `PromotionHealing`, a medic's: none in a game without
 *    them);
 * 3. each step `trunc(maximum / stepsPerMaximum)` hit points, or `hitPointsPerStep`;
 * 4. all of it if `fullHeal` says so;
 *
 * never more than the damage it has.
 */
export const healAmount = (
  cityRegistry: CityRegistry,
  landMassRegistry: LandMassRegistry,
  unit: Unit,
  {
    hitPointsPerStep,
    stepsPerMaximum,
    restSteps,
    nearCity,
    inCityMultiplier,
    fullHeal = () => false,
    distance = tileDistance,
  }: HealingOptions,
  ruleRegistry: RuleRegistry = ruleRegistryInstance
): number => {
  const damage = unit.damage();

  if (damage <= 0) {
    return 0;
  }

  const [, maximum] = unit.hitPoints(),
    nearest = nearestOwnCity(cityRegistry, landMassRegistry, unit, distance),
    city = nearest !== null && nearest[1] === 0 ? nearest[0] : null;

  if (fullHeal(unit, city)) {
    return damage;
  }

  let steps = restSteps(unit);

  if (
    nearCity !== undefined &&
    nearest !== null &&
    nearest[1] <= nearCity.distance &&
    (nearCity.appliesTo ?? (() => true))(unit)
  ) {
    steps += nearCity.steps(unit, nearest[0]);
  }

  if (city !== null) {
    steps *= inCityMultiplier;
  }

  // A step more for each a promotion gives, after the city's multiplier: a medic's is a step a turn wherever it is.
  steps += promotionHealingSteps(unit, ruleRegistry);

  return Math.min(
    damage,
    Math.max(
      0,
      stepHitPoints(maximum, { hitPointsPerStep, stepsPerMaximum }) * steps
    )
  );
};

/**
 * The damage `unit`, having moved, takes from `decay` (OpenCiv2, `civ_heal_units`): a step a turn, but never so much
 *  that it has no hit points left. 0 for a unit it doesn't apply to.
 */
export const decayAmount = (
  unit: Unit,
  { hitPointsPerStep, stepsPerMaximum, decay }: HealingOptions
): number => {
  if (decay === undefined || !decay.appliesTo(unit)) {
    return 0;
  }

  const [remaining, maximum] = unit.hitPoints();

  return Math.max(
    0,
    Math.min(
      stepHitPoints(maximum, { hitPointsPerStep, stepsPerMaximum }) *
        decay.steps,
      remaining - 1
    )
  );
};

/** The description the `TurnStart` rule of `healingRules` carries, so a game's rules say that it heals units. */
export const HEALS_UNITS = 'heals_units';

/**
 * A ruleset's healing rules:
 *
 * - a `Moved` rule that marks a unit that moved (`countsAsMove`) with `MovedThisTurn`;
 * - a `TurnStart` rule, `High` so it comes before a game's own rule that gives units their moves, that for each of the
 *   player's units takes the mark off and then heals a unit that had none (`healAmount`), or applies `decay` to one
 *   that had it (`decayAmount`).
 *
 * The `TurnStart` rule is described as `{ type: 'heals_units' }` (`HEALS_UNITS`), with no subject, so a reader that
 *  asks whether the game heals its units (core-unit-promotion's `hasHealing`) finds it. Nothing reads it while the rule
 *  runs.
 */
export const healingRules = (
  {
    cityRegistry = cityRegistryInstance,
    landMassRegistry = landMassRegistryInstance,
    ruleRegistry = ruleRegistryInstance,
    unitImprovementRegistry = unitImprovementRegistryInstance,
    unitRegistry = unitRegistryInstance,
  }: HealingDependencies,
  options: HealingOptions
): (Moved | TurnStart)[] => {
  const {
      prefix,
      countsAsMove = (unit: Unit, action: Action): boolean =>
        action.from() !== action.to(),
    } = options,
    id = (name: string): string[] =>
      prefix === undefined ? [] : [`${prefix}:${name}`];

  return [
    new Moved(
      ...id('unit/moved/healing'),
      new Criterion((unit: Unit): boolean => !unit.destroyed()),
      new Criterion(countsAsMove),
      new Criterion(
        (unit: Unit): boolean =>
          !hasImprovement(unitImprovementRegistry, unit, MovedThisTurn)
      ),
      new Effect((unit: Unit): void =>
        unitImprovementRegistry.register(new MovedThisTurn(unit))
      )
    ),
    new TurnStart(
      ...id('player/turn-start/heal-units'),
      new High(),
      new Description({ type: HEALS_UNITS }),
      new Effect((player: Player): void =>
        unitRegistry.getByPlayer(player).forEach((unit: Unit): void => {
          if (unit.destroyed()) {
            return;
          }

          const marks = unitImprovementRegistry
            .getByUnit(unit)
            .filter(
              (unitImprovement: UnitImprovement): boolean =>
                unitImprovement instanceof MovedThisTurn
            );

          if (marks.length > 0) {
            unitImprovementRegistry.unregister(...marks);

            const decay = decayAmount(unit, options);

            if (decay > 0) {
              unit.setDamage(unit.damage() + decay);
            }

            return;
          }

          const heal = healAmount(
            cityRegistry,
            landMassRegistry,
            unit,
            options,
            ruleRegistry
          );

          if (heal > 0) {
            unit.setDamage(unit.damage() - heal);
          }
        })
      )
    ),
  ];
};

export default healingRules;
