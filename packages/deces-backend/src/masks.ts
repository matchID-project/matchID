import { Sort, GeoPoint } from './models/entities';

export const ageValidationMask = (ageString: string): boolean => {
    return /^(|[0-9]|[1-9]([0-9]|[0-3][0-9]))$/.test(ageString);
}

export const ageRangeValidationMask = (ageRangeString: string): boolean => {
    if (/[0-9\/]+\-[0-9\/]+/.test(ageRangeString)) {
        const ages = ageRangeString.split('-');
        return ages.every(d => ageValidationMask(d)) && (Number(ages[0])<Number(ages[1]));
    } else {
        return ageValidationMask(ageRangeString);
    }
}

export const ageRangeTransformMask = (ageRangeString: string|number): number|string|string[] => {
    if ((typeof(ageRangeString) === 'string') && (/[0-9\/]+\-[0-9\/]+/.test(ageRangeString))) {
        return ageRangeString.split('-').map(d => d);
    } else {
        return ageRangeString;
    }
}

export const dateValidationMask = (value: string): boolean =>
    /^(?:(?:[0-3]\d\/[0-1]\d\/)?(?:0000|1[89]\d{2}|20\d{2}))?$/.test(value);

export const dateRangeValidationMask = (value: string): boolean => {
    const range = isDateRange(value);
    if (range) return [range[1], range[2]].every(dateValidationMask);
    const limit = isDateLimit(value);
    return limit ? Boolean(limit[2]) && dateValidationMask(limit[2]) : dateValidationMask(value);
};

const dateRangeRegexp = /^(\d{4}|\d{4}[./-]?\d{2}[./-]?\d{2}|\d{2}[./-]?\d{2}[./-]?\d{4})\s*-\s*(\d{4}|\d{4}[./-]?\d{2}[./-]?\d{2}|\d{2}[./-]?\d{2}[./-]?\d{4})$/;

export const isDateRange = (value: string): string[] => dateRangeRegexp.exec(value);

export const isDateLimit = (value: string): string[] =>
    ['<', '>'].includes(value[0]) ? [null, value[0], value.substring(1).trim()] : undefined;

export const dateExpressionTransform = (value: string | number, input: string, output: string): string => {
    const transform = (part: string) => /^\d{4}$/.test(part) ? part : dateTransform(part, input, output);
    const date = value.toString().trim();
    const range = isDateRange(date);
    if (range) return transform(range[1]) + '-' + transform(range[2]);
    const limit = isDateLimit(date);
    return limit ? limit[1] + transform(limit[2]) : transform(date);
};

export const dateTransform = (dateString: string|number, dateFormatInput: string, dateFormatOutput?: string): string => {
  if (!dateString || dateString.toString().trim().length === 0) { return '' }
  if (dateFormatInput === dateFormatOutput) { return dateString.toString() }
  // input format
  let yyyy;
  let yyyyIdx = dateFormatInput.indexOf("yyyy")
  if (yyyyIdx > -1) {
    yyyy = dateString.toString().slice(yyyyIdx, yyyyIdx + 4)
  } else {
    yyyyIdx = dateFormatInput.indexOf("YYYY")
    if (yyyyIdx > -1) {
      yyyy = dateString.toString().slice(yyyyIdx, yyyyIdx + 4)
    }
  }
  let MM;
  let MMIdx = dateFormatInput.indexOf("MM")
  if (MMIdx > -1) {
    MM = dateString.toString().slice(MMIdx, MMIdx + 2)
  } else {
    MMIdx = dateFormatInput.indexOf("mm")
    if (MMIdx > -1) {
      MM = dateString.toString().slice(MMIdx, MMIdx + 2)
    }
  }
  let dd;
  let ddIdx = dateFormatInput.indexOf("dd")
  if (ddIdx > -1) {
    dd = dateString.toString().slice(ddIdx, ddIdx + 2)
  } else {
    ddIdx = dateFormatInput.indexOf("DD")
    if (ddIdx > -1) {
      dd = dateString.toString().slice(ddIdx, ddIdx + 2)
    }
  }

  // output format
  if (yyyyIdx > -1) {
    dateFormatOutput = dateFormatOutput.replace("yyyy", yyyy)
    dateFormatOutput = dateFormatOutput.replace("YYYY", yyyy)
  }
  if (MMIdx > -1) {
    dateFormatOutput = dateFormatOutput.replace("MM", MM)
    dateFormatOutput = dateFormatOutput.replace("mm", MM)
  }
  if (ddIdx > -1) {
    dateFormatOutput = dateFormatOutput.replace("dd", dd)
    dateFormatOutput = dateFormatOutput.replace("DD", dd)
  }
  // remove default output format alphanumerical characters
  return dateFormatOutput.replace(/dd|MM/g, '00').replace('yyyy', '0000')
}

export const dateTransformMask = (dateString: string|number): string => {
  if (typeof(dateString) === 'string') {
    return dateString.replace(/(\d{2})\/(\d{2})\/(\d{4})/,'$3$2$1');
  } else {
    return dateString.toString()
  }
}

export const dateRangeTransformMask = (value: string): string|string[] => {
  const range = isDateRange(value);
  if (range) return [dateTransformMask(range[1]), dateTransformMask(range[2])];
  const limit = isDateLimit(value);
  if (limit) {
    const date = dateTransformMask(limit[2]);
    return limit[1] === '>' ? [date, null] : [null, date];
  }
  return dateTransformMask(value);
};

export const sexValidationMask = (sex: string): boolean => {
    return /^(F|M|H)?$/.test(sex);
}

export const sexTransformMask = (sex: string): string => {
    return sex.replace(/^(H).*$/,'M').replace(/^(F|M).*$/,'$1');
}

export const sortValidationMask = (sort: string|Sort[]): boolean => {
  if (typeof(sort) === 'string') {
    try {
      if (Object.values(JSON.parse(sort)).length > 0) {
        return true;
      } else {
        return false;
      }
    } catch (e) {
      return false;
    }
  } else {
    try {
      if (Object.values(sort).length > 0) return true;
      return false;
    } catch (e) {
      return false;
    }
  }
}

export const geoPointValidationMask = (geoPoint: string|GeoPoint): boolean => {
  if (typeof(geoPoint) === 'string') {
    try {
      if (Object.values(JSON.parse(geoPoint)).length > 0) {
        if (JSON.parse(geoPoint).latitude && JSON.parse(geoPoint).longitude && JSON.parse(geoPoint).distance) {
          return true;
        } else {
          return false;
        }
      } else {
        return false;
      }
    } catch (e) {
      return false;
    }
  } else {
    try {
      if (Object.values(geoPoint).length > 0) {
        if (geoPoint.latitude && geoPoint.longitude && geoPoint.distance) {
          return true;
        } else {
          return false;
        }
      } else {
      return false;
      }
    } catch (e) {
      return false;
    }
  }
}

export const sortTransformationMask = (sort: string|Sort[]): Sort[] => {
  return (typeof(sort) === 'string') ? Object.values(JSON.parse(sort)) : Object.values(sort)
}

export const sourceValidationMask = (source: string): boolean => {
  if (/([0-9]{4}|2021-m[0-9]{2})/.test(source)) {
    return true;
  } else {
    return false;
  }
}

export const aggsValidationMask = (aggs: string|string[]): boolean => {
  if (typeof(aggs) === 'string') {
    try {
      if (Array.isArray(JSON.parse(aggs)) && JSON.parse(aggs).length > 0) {
        return true;
      } else {
        return false;
      }
    } catch (e) {
      return false;
    }
  } else {
    try {
      if (Array.isArray(aggs) && aggs.length > 0 ) {
        return true;
      } else {
        return false
      }
    } catch (e) {
      return false;
    }
  }
}

export const geoPointTransformMask = (geoPoint: GeoPoint|string): GeoPoint => {
  return (typeof(geoPoint) === 'string') ? JSON.parse(geoPoint) : geoPoint
}

export const aggsTransformMask = (aggs: string|string[]): string[] => {
  return (typeof(aggs) === 'string') ? JSON.parse(aggs) : aggs
}

export const fuzzyValidation = (fuzzy: string|boolean): boolean => {
  if (typeof(fuzzy) === 'string') {
    try {
      if (fuzzy === 'true' || fuzzy === 'false') {
        return true;
      } else {
        return false;
      }
    } catch (e) {
      return false;
    }
  } else if (typeof(fuzzy) === 'boolean') {
    return true;
  } else {
    return false;
  }
}

export const fuzzyTransform = (fuzzy: string|boolean): boolean => {
  return typeof(fuzzy) === 'string'
    ? fuzzy === 'true'
      ? true :
        false
    : fuzzy
}
