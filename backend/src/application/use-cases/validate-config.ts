import { IConfigRepository } from '../../domain/interfaces/config-repository';
import { CrossServiceValidator } from '../../domain/services/cross-service-validator';
import {
  nrfConfigSchema,
  amfConfigSchema,
  smfConfigSchema,
  upfConfigSchema,
  ausfConfigSchema,
} from '../../domain/services/validation-schemas';
import { ValidationResult, ValidationError } from '../../domain/value-objects/validation-result';
import { ValidationResultDto } from '../dto';
import { AllConfigsDto } from '../dto';
import pino from 'pino';

export class ValidateConfigUseCase {
  private readonly crossValidator = new CrossServiceValidator();

  constructor(
    private readonly configRepo: IConfigRepository,
    private readonly logger: pino.Logger,
  ) {}

  async validateCurrent(): Promise<ValidationResultDto> {
    this.logger.info('Validating current configurations');
    const configs = await this.configRepo.loadAll();
    const result = this.crossValidator.validate(configs);
    return this.toDto(result);
  }

  /**
   * Validate what an Apply of `proposed` would WRITE: each submitted document
   * merged over the file on disk, the same way the repository's save merges
   * it (maps merge, everything else replaces, null deletes). Validating only
   * the files on disk -- what this route used to do -- checks the previous
   * Apply, never the edits in front of the operator.
   */
  async validateProposed(proposed: Record<string, unknown>): Promise<ValidationResultDto> {
    const current = await this.configRepo.loadAll();
    return this.toDto(this.crossValidator.validate(mergeProposed(current, proposed)));
  }

  /**
   * Error-severity issues the proposed edits would ADD. Apply refuses only
   * these: a problem already in the files must not block every later Apply.
   */
  async newErrorsFrom(proposed: Record<string, unknown>): Promise<ValidationError[]> {
    const current = await this.configRepo.loadAll();
    const key = (e: ValidationError): string => `${e.field}\u0000${e.message}`;
    try {
      const before = new Set(this.crossValidator.validate(current).errors.map(key));
      return this.crossValidator.validate(mergeProposed(current, proposed)).errors.filter((e) => !before.has(key(e)));
    } catch (err) {
      // A validator that cannot cope with some config shape must not turn
      // into "Apply is broken"; Apply behaved this way before it validated.
      this.logger.warn({ err: String(err) }, 'Pre-apply validation could not run; applying without it');
      return [];
    }
  }

  validateDto(dto: AllConfigsDto): ValidationResultDto {
    const errors: ValidationError[] = [];

    const schemas: Array<{ name: string; schema: unknown; data: unknown }> = [
      { name: 'nrf', schema: nrfConfigSchema, data: dto.nrf },
      { name: 'amf', schema: amfConfigSchema, data: dto.amf },
      { name: 'smf', schema: smfConfigSchema, data: dto.smf },
      { name: 'upf', schema: upfConfigSchema, data: dto.upf },
      { name: 'ausf', schema: ausfConfigSchema, data: dto.ausf },
    ];

    for (const { name, schema, data } of schemas) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const result = (schema as any).safeParse(data);
      if (!result.success) {
        for (const issue of result.error.issues) {
          errors.push({
            field: `${name}.${issue.path.join('.')}`,
            message: issue.message,
            service: name,
            severity: 'error',
          });
        }
      }
    }

    const validationResult = new ValidationResult(errors);
    return this.toDto(validationResult);
  }

  private toDto(result: ValidationResult): ValidationResultDto {
    return {
      valid: result.isValid,
      errors: result.allIssues.map((e) => ({
        field: e.field,
        message: e.message,
        service: e.service,
        severity: e.severity,
      })),
    };
  }
}

const isMap = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The repository's save merge (deepMerge then null removal), for validation. */
export function mergeForSave(base: unknown, overlay: unknown): unknown {
  if (overlay === null) return undefined;
  if (!isMap(overlay) || !isMap(base)) return stripNulls(overlay);
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(overlay)) {
    const merged = mergeForSave(base[k], v);
    if (merged === undefined) delete out[k];
    else out[k] = merged;
  }
  return out;
}

function stripNulls(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripNulls).filter((x) => x !== undefined);
  if (isMap(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) {
      const c = x === null ? undefined : stripNulls(x);
      if (c !== undefined) out[k] = c;
    }
    return out;
  }
  return v;
}

/** The configs as they would be after saving each proposed document. */
export function mergeProposed<T extends object>(current: T, proposed: Record<string, unknown>): T {
  const out: Record<string, unknown> = { ...(current as Record<string, unknown>) };
  for (const [svc, doc] of Object.entries(proposed ?? {})) {
    const existing = out[svc] as { rawYaml?: unknown } | undefined;
    if (!existing || !isMap(doc)) continue;
    out[svc] = { ...existing, rawYaml: mergeForSave(existing.rawYaml ?? {}, doc) };
  }
  return out as T;
}
