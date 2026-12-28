/**
 * Lightweight deterministic JSON Schema validator (supports required, type,
 * enum, properties, items, minItems, minimum, maximum, minLength, pattern)
 * so Gateway validates Agent Cards and Skill inputs/outputs with zero native deps.
 */
export function validateAgainstSchema(schema, value, pathLabel = '$') {
  const errors = [];
  if (!schema || typeof schema !== 'object') return { valid: true, errors };

  const checkType = (expectedType, val) => {
    if (expectedType === 'null') return val === null;
    if (expectedType === 'array') return Array.isArray(val);
    if (expectedType === 'integer') return typeof val === 'number' && Number.isInteger(val);
    if (expectedType === 'object') return val !== null && typeof val === 'object' && !Array.isArray(val);
    return typeof val === expectedType;
  };

  const walk = (sch, val, p) => {
    if (!sch || typeof sch !== 'object') return;

    if (sch.const !== undefined && val !== sch.const) {
      errors.push(`${p}: expected const ${JSON.stringify(sch.const)}`);
      return;
    }

    if (sch.type !== undefined) {
      const types = Array.isArray(sch.type) ? sch.type : [sch.type];
      if (!types.some((t) => checkType(t, val))) {
        errors.push(`${p}: expected type ${types.join('|')}, got ${val === null ? 'null' : Array.isArray(val) ? 'array' : typeof val}`);
        return;
      }
    }

    if (Array.isArray(sch.enum) && !sch.enum.includes(val)) {
      errors.push(`${p}: value ${JSON.stringify(val)} not in enum [${sch.enum.join(', ')}]`);
    }

    if (typeof val === 'string') {
      if (sch.minLength !== undefined && val.length < sch.minLength) {
        errors.push(`${p}: length ${val.length} < minLength ${sch.minLength}`);
      }
      if (sch.maxLength !== undefined && val.length > sch.maxLength) {
        errors.push(`${p}: length ${val.length} > maxLength ${sch.maxLength}`);
      }
      if (sch.pattern !== undefined) {
        const re = new RegExp(sch.pattern);
        if (!re.test(val)) {
          errors.push(`${p}: string "${val}" does not match pattern ${sch.pattern}`);
        }
      }
    }

    if (typeof val === 'number') {
      if (sch.minimum !== undefined && val < sch.minimum) {
        errors.push(`${p}: ${val} < minimum ${sch.minimum}`);
      }
      if (sch.maximum !== undefined && val > sch.maximum) {
        errors.push(`${p}: ${val} > maximum ${sch.maximum}`);
      }
    }

    if (Array.isArray(val)) {
      if (sch.minItems !== undefined && val.length < sch.minItems) {
        errors.push(`${p}: array length ${val.length} < minItems ${sch.minItems}`);
      }
      if (sch.items && typeof sch.items === 'object') {
        val.forEach((item, idx) => walk(sch.items, item, `${p}[${idx}]`));
      }
    }

    if (val !== null && typeof val === 'object' && !Array.isArray(val)) {
      if (Array.isArray(sch.required)) {
        for (const key of sch.required) {
          if (!Object.prototype.hasOwnProperty.call(val, key)) {
            errors.push(`${p}: missing required property "${key}"`);
          }
        }
      }
      if (sch.properties && typeof sch.properties === 'object') {
        for (const [k, propSchema] of Object.entries(sch.properties)) {
          if (Object.prototype.hasOwnProperty.call(val, k)) {
            walk(propSchema, val[k], `${p}.${k}`);
          }
        }
      }
    }
  };

  walk(schema, value, pathLabel);
  return { valid: errors.length === 0, errors };
}
