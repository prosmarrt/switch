import { Project, UnitType } from '../types';

/**
 * The property categories, the labels and the wording here are copied from the WiFi planner
 * (prosmart-wifi-heatmap-planner, ClientInfoBar / duplexLayout) so a plan made in either app reads
 * the same to a client. The ids are stored on the project, the labels are only ever displayed.
 */
export const UNIT_TYPES: { id: UnitType; label: string; tagline: string }[] = [
  { id: 'villa', label: 'Villa', tagline: 'Multi-level residence' },
  { id: 'apartment', label: 'Apartment', tagline: 'Flat or duplex apartment' },
  { id: 'townhouse', label: 'Townhouse', tagline: 'Vertical multi-storey home' },
  { id: 'office', label: 'Office', tagline: 'Commercial workspace' },
  { id: 'penthouse', label: 'Penthouse', tagline: 'Top-floor suite' },
];

export function getUnitTypeLabel(unitType: UnitType | undefined): string {
  switch (unitType) {
    case 'villa':
      return 'Luxury Villa';
    case 'apartment':
      return 'Apartment / Flat';
    case 'townhouse':
      return 'Townhouse';
    case 'office':
      return 'Commercial Office';
    case 'penthouse':
      return 'Penthouse';
    case 'custom':
      return 'Custom Property';
    default:
      return 'Residential Property';
  }
}

/**
 * The name to print for the client. An empty client field falls back to the project name, so a
 * report never says "N/A" for a plan that already carries a name. Nothing is written back: a value
 * he typed stays exactly as he typed it, and the project name is read live at print time.
 */
export function clientNameOf(project: Project): string {
  return (project.clientName || '').trim() || (project.name || '').trim();
}

/** Email and phone on one line, as the planner prints them. Empty when neither is filled in. */
export function contactDetailsOf(project: Project): string {
  return [(project.contactEmail || '').trim(), (project.contactPhone || '').trim()].filter(Boolean).join(' • ');
}

/** Who prepared the plan: the client block's own field, else the report's engineer name. */
export function preparedByOf(project: Project): string {
  return (project.preparedBy || '').trim() || (project.reportSettings?.engineerName || '').trim();
}
