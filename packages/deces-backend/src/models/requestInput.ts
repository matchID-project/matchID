import { dateExpressionTransform } from '../masks';
import {
  fullTextWithQuery,
  nameWithQuery,
  sexWithQuery,
  sortWithQuery,
  aggsWithQuery,
  birthDateWithQuery,
  birthCityWithQuery,
  birthLocationCodeWithQuery,
  birthPostalCodeWithQuery,
  birthDepartmentWithQuery,
  birthCountryWithQuery,
  birthGeoPointWithQuery,
  deathDateWithQuery,
  deathAgeWithQuery,
  deathCityWithQuery,
  deathLocationCodeWithQuery,
  deathPostalCodeWithQuery,
  deathDepartmentWithQuery,
  deathCountryWithQuery,
  deathGeoPointWithQuery,
  fuzzyWithQuery,
  sourceWithQuery
} from '../fieldsWithQueries';

import { GeoPoint, RequestField, Sort } from './entities';

export const bulkSearchFields = [
  'q', 'firstName', 'lastName', 'legalName', 'sex', 'birthDate', 'birthCity', 'birthLocationCode',
  'birthPostalCode', 'birthDepartment', 'birthCountry', 'birthGeoPoint', 'deathDate', 'deathCity',
  'deathLocationCode', 'deathPostalCode', 'deathDepartment', 'deathCountry', 'deathGeoPoint',
  'deathAge', 'lastSeenAliveDate', 'source', 'size', 'fuzzy', 'block',
] as const;

export interface Block {
  scope: string[],
  'minimum_match': number,
  should?: boolean
}

export type AggsInputParams = 'firstName'|'lastName'|'birthDate'|'birthCity'|'birthDepartment'|'birthCountry'|'deathDate'|'deathCity'|'deathDepartment'|'deathCountry'|'deathAge'|'sex';

/**
 * These are all the query parameters
 * @tsoaModel
 * @example
 * {
 *   "firstName": "Georges",
 *   "lastName": "Pompidou",
 *   "sex": "M",
 *   "deathCity": "Paris"
 * }
 */
export interface RequestBody {
 [key: string]: any; // Index signature
 /**
  * Le temps durant lequel le contexte de la requête doit être garde
  */
 scroll?: string;
 /**
  * Identifiant technique du contexte
  */
 scrollId?: string;
 /**
  * Nombre d\'identités retourne par page
  */
 size?: number;
 /**
  * Numéro de page
  */
 page?: number;
 /**
  * Tri sur les colonnes (à préciser sur la structure du champs)
  */
 sort?: string|Sort[];
 /**
  * Simple query
  */
 fullText?: string;
 /**
  * Prénom
  */
 firstName?: string;
 /**
  * Nom de famille
  */
 lastName?: string;
 /**
  * Nom d'usage
  */
 legalName?: string;
 /**
  * Sexe
  */
 sex?: 'M'|'F'|'H';
 /**
  * Date de naissance au format\: JJ/MM/AAAA<br>  <li> Pour une date inconnue les valeurs sont 0000 pour AAAA; 00 pour MM et JJ</li><br> <li> Une recherche par tranche de date est également possible sous la forme: JJ/MM/AAAA - JJ/MM/AAAA</li>
  */
 birthDate?: string|number;
 /**
  * Libellé de la commune de naissance (pour les personnes nées en France ou dans les DOM/TOM/COM)
  */
 birthCity?: string;
 /**
  * Code postal du lieu de naissance (commune pour les personnes nées en France ou dans les DOM/TOM/COM, ou code pays)
  */
 birthPostalCode?: string;
 /**
  * Code INSEE du lieu de naissance (commune pour les personnes nées en France ou dans les DOM/TOM/COM, ou code pays)
  */
 birthLocationCode?: string;
 /**
  * Code département du lieu de naissance
  */
 birthDepartment?: string|number;
 /**
  * Libellé de pays de naissance en clair (pour les personnes nées à l'étranger)
  */
 birthCountry?: string;
 /**
  * Coordonnées GPS du point de naissance
  */
 birthGeoPoint?: GeoPoint;
 /**
  * Date de décès au format\: JJ/MM/AAAA. <br> <li> Pour une date inconnue les valeurs sont 0000 pour AAAA; 00 pour MM et JJ</li>.<br> <li> Une recherche par tranche de date est également possible sous la forme: JJ/MM/AAAA - JJ/MM/AAAA</li>
  */
 deathDate?: string|number;
 /**
  * Libellé de la commune de décès (pour les personnes nées en France ou dans les DOM/TOM/COM)
  */
 deathCity?: string;
 /**
  * Code postal du lieu de décès (commune pour les personnes décédées en France ou dans les DOM/TOM/COM, ou code pays)
  */
 deathPostalCode?: string;
 /**
  * Code INSEE du lieu de décès (commune pour les personnes décédées en France ou dans les DOM/TOM/COM, ou code pays)
  */
 deathLocationCode?: string;
 /**
  * Code département du lieu de décès
  */
 deathDepartment?: string|number;
 /**
  * Pays du lieu de décès
  */
 deathCountry?: string;
 /**
  * Coordonnées GPS du point de décès
 */
 deathGeoPoint?: GeoPoint;
 /**
  * Age du décès
  */
 deathAge?: string|number;
 /**
  * Recherche floue ou exacte
  */
 fuzzy?: string|boolean;
 /**
  * Age du décès
  */
 lastSeenAliveDate?: string;
 /**
  * Nom du fichier INSEE source
  */
 source?: string;
 /**
  * Langage entête
  */
 headerLang?: string;
 /**
  * Champs à aggréger
  */
 aggs?: AggsInputParams[];
  /**
  * Nombre de clé max d'aggrégation
  */
 aggsSize?: number;
}


export interface RequestInputParams {
  q?: string;
  firstName?: string;
  lastName?: string;
  legalName?: string;
  sex?: string;
  birthDate?: string|number;
  birthCity?: string;
  birthPostalCode?: string;
  birthLocationCode?: string;
  birthDepartment?: string|number;
  birthCountry?: string;
  birthGeoPoint?: GeoPoint|string;
  deathDate?: string|number;
  deathCity?: string;
  deathPostalCode?: string;
  deathLocationCode?: string;
  deathDepartment?: string|number;
  deathCountry?: string;
  deathGeoPoint?: GeoPoint|string;
  deathAge?: string|number;
  lastSeenAliveDate?: string;
  source?: string;
  id?: string;
  scroll?: string;
  scrollId?: string;
  size?: number;
  page?: number;
  fuzzy?: string|boolean;
  sort?: string|Sort[];
  aggs?: string|string[];
  aggsSize?: number;
  block?: Block;
  dateFormat?: any;
}

export interface InvalidRequestField {
  field: string;
  code: 'INVALID_FIELD';
}

export class RequestInput {
  [key: string]: any; // Index signature
  fullText?: RequestField;
  firstName?: RequestField;
  lastName?: RequestField;
  legalName?: RequestField;
  sex?: RequestField;
  birthDate?: RequestField;
  birthCity?: RequestField;
  birthPostalCode?: RequestField;
  birthLocationCode?: RequestField;
  birthDepartment?: RequestField;
  birthCountry?: RequestField;
  birthGeoPoint?: RequestField;
  deathDate?: RequestField;
  deathCity?: RequestField;
  deathPostalCode?: RequestField;
  deathLocationCode?: RequestField;
  deathDepartment?: RequestField;
  deathCountry?: RequestField;
  deathGeoPoint?: RequestField;
  deathAge?: RequestField;
  lastSeenAliveDate?: RequestField;
  source?: RequestField;
  id?: string;
  size?: number;
  scroll?: string;
  scrollId?: string;
  page?: number;
  fuzzy?: RequestField;
  afterKey?: number;
  aggs?: RequestField;
  aggsSize?: number;
  sort?: RequestField;
  block?: Block;
  dateFormat?: string;
  metadata?: any;
  errors: InvalidRequestField[] = [];

  get validationResponse(): {msg: string[]; details: InvalidRequestField[]} {
    return {msg: this.errors.map(({field}) => `invalid ${field}`), details: this.errors};
  }

  constructor(params: RequestInputParams) {
    this.size = params.size !== undefined ? params.size : 20;
    this.page = params.page ? params.page : 1;
    this.scroll = params.scroll ? params.scroll : '';
    this.scrollId = params.scrollId ? params.scrollId : '';
    this.sort = params.sort ? sortWithQuery(params.sort) : {value: [{score: 'desc'}]};
    this.aggs = aggsWithQuery(params.aggs);
    this.aggsSize = params.aggsSize !== undefined ? params.aggsSize : 250;
    this.block = params.block;
    this.id = params.id;
    this.dateFormat = params.dateFormat;
    const dateFormat = this.dateFormat || 'dd/MM/yyyy';
    const normalize = (date: string | number) => dateExpressionTransform(date.toString(), dateFormat, 'dd/MM/yyyy');
    const birthDateTransformed = params.birthDate ? normalize(params.birthDate) : undefined;
    const deathDateTransformed = params.lastSeenAliveDate ? '>' + normalize(params.lastSeenAliveDate)
      : params.deathDate ? normalize(params.deathDate) : undefined;
    this.source = sourceWithQuery(params.source);

    this.fuzzy = fuzzyWithQuery(params.fuzzy)
    const transformedFuzzy = this.fuzzy ? this.fuzzy.mask.transform(this.fuzzy.value) : true;
    this.fullText = fullTextWithQuery(params.q);
    this.name = nameWithQuery({
      first: params.firstName,
      last: params.lastName,
      legal: params.legalName
    }, transformedFuzzy);
    this.sex = sexWithQuery(params.sex);
    this.birthDate = birthDateWithQuery(birthDateTransformed, transformedFuzzy);
    this.birthCity = birthCityWithQuery(params.birthCity, transformedFuzzy);
    this.birthLocationCode = birthLocationCodeWithQuery(params.birthLocationCode);
    this.birthPostalCode = birthPostalCodeWithQuery(params.birthPostalCode);
    this.birthDepartment = birthDepartmentWithQuery(params.birthDepartment);
    this.birthCountry = birthCountryWithQuery(params.birthCountry, transformedFuzzy);
    this.birthGeoPoint = birthGeoPointWithQuery(params.birthGeoPoint);
    this.deathDate = deathDateWithQuery(deathDateTransformed, transformedFuzzy);
    this.deathAge = deathAgeWithQuery(params.deathAge);
    this.deathCity = deathCityWithQuery(params.deathCity, transformedFuzzy);
    this.deathLocationCode = deathLocationCodeWithQuery(params.deathLocationCode);
    this.deathPostalCode = deathPostalCodeWithQuery(params.deathPostalCode);
    this.deathDepartment = deathDepartmentWithQuery(params.deathDepartment);
    this.deathCountry = deathCountryWithQuery(params.deathCountry, transformedFuzzy);
    this.deathGeoPoint = deathGeoPointWithQuery(params.deathGeoPoint);

    for (const field of Object.keys(this)) {
      const input = this[field];
      if (input?.mask?.validation && !input.mask.validation(input.value)) {
        this.errors.push({field: field === 'deathDate' && params.lastSeenAliveDate ? 'lastSeenAliveDate' : field, code: 'INVALID_FIELD'});
      }
    }
  }
}
