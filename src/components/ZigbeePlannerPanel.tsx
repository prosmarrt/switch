import React, { useState } from 'react';
import { 
  Radio, 
  ShieldCheck, 
  AlertTriangle, 
  Sliders, 
  Layers, 
  Plus, 
  Trash2, 
  Server,
  Zap,
  Info,
  Wifi,
  Cpu,
  Sparkles,
  Box,
  LayoutGrid,
  CheckCircle2
} from 'lucide-react';
import { Project, ZigbeeHub, WallAttenuationType, SmartProtocol, SwitchHardwareType } from '../types';
import { calculateZigbeeMeshStatus } from '../utils/calculator';
import { buildPlacementRecommendation } from '../utils/placementAdvisor';
import { SMART_PROTOCOLS, SWITCH_HARDWARE_TYPES, getProductSkuDetails } from '../services/smartHardwareConfig';

interface ZigbeePlannerPanelProps {
  project: Project;
  onUpdateConfig: (config: Project['zigbeeConfig']) => void;
  onAddHub: (hub: Omit<ZigbeeHub, 'id'>) => void;
  onDeleteHub: (hubId: string) => void;
  onSwitchToViewer: () => void;
  onSelectProtocol?: (protocol: SmartProtocol) => void;
}

export const ZigbeePlannerPanel: React.FC<ZigbeePlannerPanelProps> = ({
  project,
  onUpdateConfig,
  onAddHub,
  onDeleteHub,
  onSwitchToViewer,
  onSelectProtocol,
}) => {
  const { zigbeeConfig, detections } = project;
  const [activeProtoTab, setActiveProtoTab] = useState<SmartProtocol>(project.defaultProtocol || 'zigbee');
  const activeHardware = project.defaultSwitchHardwareType || 'touch_push';

  const status = calculateZigbeeMeshStatus(detections, zigbeeConfig, project.drawings);
  // Fully local advice for the protocol on screen: best hub/AP position, what is out of
  // reach, and what to move. No API call is involved.
  const advice = buildPlacementRecommendation(
    detections,
    zigbeeConfig,
    zigbeeConfig.hubs,
    activeProtoTab,
    project.drawings
  );

  const totalDevices = detections.length;

  // One row per device, in hop order: the parent it reads from, the hop that follows from the
  // chain, and the signal at that link. This is the table he asked for: the link, not a band.
  const meshRows = [...status.evaluatedDetections].sort(
    (a, b) =>
      (a.meshHopCount ?? 99) - (b.meshHopCount ?? 99) ||
      (a.meshLabel || '').localeCompare(b.meshLabel || '', undefined, { numeric: true })
  );
  const wifiApRecommended = Math.max(1, Math.ceil(totalDevices / 35));
  const threadBorderRoutersRecommended = Math.max(1, Math.ceil(totalDevices / 50));

  const hubModels = [
    {
      name: 'ProSmart Zigbee 3.0 Ethernet Gateway',
      maxNodes: 128,
      desc: 'Wired RJ45 PoE/Ethernet backhaul, industrial grade, recommended for luxury villas & large residences.',
      idealFor: 'Villas & High Reliability',
    },
    {
      name: 'ProSmart Multi-Mode Wi-Fi Gateway',
      maxNodes: 64,
      desc: 'Dual-band Wi-Fi + Zigbee 3.0 coordinator, compact wall-mount, ideal for apartments.',
      idealFor: 'Apartments & Condos',
    },
    {
      name: 'ProSmart Mini USB Coordinator',
      maxNodes: 32,
      desc: 'Plug-and-play USB coordinator for secondary zones or garden outbuildings.',
      idealFor: 'Secondary Zones',
    },
  ];

  return (
    <div className="flex-1 overflow-y-auto p-6 bg-slate-950 text-slate-100 space-y-6">
      {/* Title & Overview Banner */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 pb-5 border-b border-slate-800">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <Radio className="w-5 h-5 text-sky-400" />
            <h1 className="text-xl font-bold tracking-tight text-white">
              Smart Network & RF Infrastructure Planner
            </h1>
            <span className="text-xs px-2 py-0.5 rounded font-mono font-bold uppercase bg-sky-500/10 text-sky-400 border border-sky-500/30">
              {activeProtoTab.toUpperCase()} ARCHITECTURE
            </span>
          </div>
          <p className="text-xs text-slate-400">
            Simulate wireless propagation, calculate gateway/AP capacity, and size infrastructure across all floors.
          </p>
        </div>

        <div className="flex items-center gap-2.5">
          <button
            onClick={onSwitchToViewer}
            className="flex items-center gap-2 px-4 py-2 bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold rounded-lg shadow-lg shadow-purple-950 transition-all self-start md:self-auto"
          >
            <Layers className="w-4 h-4" />
            View Wave Map on Floor Plan
          </button>
        </div>
      </div>

      {/* Protocol Architecture Navigation Tabs */}
      <div className="flex items-center gap-2 p-1.5 bg-slate-900 border border-slate-800 rounded-xl overflow-x-auto">
        {[
          { id: 'zigbee' as SmartProtocol, label: 'Zigbee 3.0 Mesh', icon: <Radio className="w-3.5 h-3.5 text-purple-400" />, sub: `${status.recommendedHubs} needed` },
          { id: 'thread' as SmartProtocol, label: 'Thread Mesh', icon: <Cpu className="w-3.5 h-3.5 text-emerald-400" />, sub: `${threadBorderRoutersRecommended} Border Routers` },
          { id: 'matter' as SmartProtocol, label: 'Matter Standard', icon: <Sparkles className="w-3.5 h-3.5 text-amber-400" />, sub: 'Multi-Admin Bridge' },
          { id: 'wifi' as SmartProtocol, label: 'Wi-Fi AP Load', icon: <Wifi className="w-3.5 h-3.5 text-blue-400" />, sub: `${wifiApRecommended} APs Recommended` },
        ].map(tab => {
          const isActive = activeProtoTab === tab.id;
          return (
            <button
              key={tab.id}
              onClick={() => {
                setActiveProtoTab(tab.id);
                if (onSelectProtocol) onSelectProtocol(tab.id);
              }}
              className={`flex items-center gap-2 px-3.5 py-2 rounded-lg text-xs font-bold transition-all whitespace-nowrap shrink-0 border ${
                isActive
                  ? 'bg-slate-800 text-white border-sky-500 shadow-md shadow-slate-950 ring-1 ring-sky-500/50'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/40 border-transparent'
              }`}
            >
              {tab.icon}
              <span>{tab.label}</span>
              <span className="text-[10px] px-1.5 py-0.2 rounded font-mono font-normal bg-slate-950/80 text-slate-400">
                {tab.sub}
              </span>
            </button>
          );
        })}
      </div>

      {/* Switch Hardware Form Factor Architecture Spec Card */}
      <div className="p-4 bg-slate-900/90 border border-slate-800 rounded-xl flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-center text-indigo-400 shrink-0">
            {activeHardware === 'mini_switch' && <Box className="w-5 h-5" />}
            {activeHardware === 'touch_push' && <LayoutGrid className="w-5 h-5" />}
            {activeHardware === 'knx_panel' && <Sliders className="w-5 h-5" />}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-bold text-white">
                Active Switch Style: {SWITCH_HARDWARE_TYPES[activeHardware].name}
              </span>
              <span className="text-[10px] px-2 py-0.5 rounded font-mono font-bold bg-indigo-950 text-indigo-300 border border-indigo-800">
                {SWITCH_HARDWARE_TYPES[activeHardware].formFactor}
              </span>
            </div>
            <p className="text-[11px] text-slate-400 mt-1">
              {SWITCH_HARDWARE_TYPES[activeHardware].description}
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 shrink-0 text-xs font-mono">
          <div className="px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-300">
            <span className="text-slate-500 mr-1.5">Wiring:</span>
            <span>{SWITCH_HARDWARE_TYPES[activeHardware].wiring}</span>
          </div>
        </div>
      </div>

      {/* KPI Cards Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Coverage Health */}
        <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
          <div className="flex items-center justify-between text-slate-400 mb-1">
            <span className="text-xs font-medium">
              {advice.usesMeshRouting ? 'RF Mesh Coverage' : 'Wi-Fi Coverage'}
            </span>
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold font-mono text-white tabular-nums">
              {status.coveragePercentage}%
            </span>
            <span className="text-xs text-slate-400">
              of devices in range
              {status.suggestedCoordinatorCount > 0
                ? ' — estimated, assuming the suggested gateway is installed'
                : ''}
            </span>
          </div>
          <div className="w-full bg-slate-800 h-1.5 rounded-full mt-3 overflow-hidden">
            <div
              className={`h-full ${
                advice.currentCoveragePercent >= 90
                  ? 'bg-emerald-500'
                  : advice.currentCoveragePercent >= 70
                  ? 'bg-amber-500'
                  : 'bg-rose-500'
              }`}
              style={{ width: `${advice.currentCoveragePercent}%` }}
            />
          </div>
        </div>

        {/* Gateway Capacity */}
        <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
          <div className="flex items-center justify-between text-slate-400 mb-1">
            <span className="text-xs font-medium">
              {advice.usesMeshRouting ? 'Gateways Required' : 'Access Points Required'}
            </span>
            <Server className="w-4 h-4 text-sky-400" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold font-mono text-white tabular-nums">
              {advice.hubsPlaced} / {advice.hubsNeeded}
            </span>
            <span className="text-xs text-slate-400">
              {advice.hubsPlaced} placed, {status.suggestedCoordinatorCount} suggested, {advice.hubsNeeded} needed
            </span>
          </div>
          <p className="text-[11px] text-slate-400 mt-2">
            {status.totalDevices} nodes · {advice.devicesPerHub} per {advice.usesMeshRouting ? 'gateway' : 'AP'}
            {advice.detectedGatewayCount > 0 ? ` · ${advice.detectedGatewayCount} read from the plan` : ''}
          </p>
        </div>

        {/* Mesh Router Repeaters */}
        <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
          <div className="flex items-center justify-between text-slate-400 mb-1">
            <span className="text-xs font-medium">
              {advice.usesMeshRouting ? 'Mesh Routers (Repeaters)' : 'Mains-Powered Devices'}
            </span>
            <Zap className="w-4 h-4 text-amber-400" />
          </div>
          <div className="flex items-baseline gap-2">
            <span className="text-2xl font-bold font-mono text-white tabular-nums">
              {
                detections.filter(
                  d =>
                    d.isZigbeeRouter &&
                    (d.category === 'light_switch' ||
                      d.category === 'shutter_switch' ||
                      d.category === 'ac_control')
                ).length
              }
            </span>
            <span className="text-xs text-slate-400">mains-powered switches</span>
          </div>
          <p className="text-[11px] text-slate-400 mt-2">
            {status.meshStats.repeaters > 0
              ? `Continuous line-powered mesh · ${status.meshStats.repeaters} repeater(s) added`
              : 'Continuous line-powered repeater mesh'}
          </p>
        </div>

        {/* Dead Zones */}
        <div className="p-4 rounded-xl bg-slate-900 border border-slate-800">
          <div className="flex items-center justify-between text-slate-400 mb-1">
            <span className="text-xs font-medium">Dead Zone Warnings</span>
            <AlertTriangle
              className={`w-4 h-4 ${status.deadZoneCount > 0 ? 'text-rose-400' : 'text-slate-500'}`}
            />
          </div>
          <div className="flex items-baseline gap-2">
            <span
              className={`text-2xl font-bold font-mono tabular-nums ${
                status.deadZoneCount > 0 ? 'text-rose-400' : 'text-emerald-400'
              }`}
            >
              {status.deadZoneCount}
            </span>
            <span className="text-xs text-slate-400">
              unreachable nodes
              {status.awaitingCoordinatorCount > 0
                ? ` · ${status.awaitingCoordinatorCount} on sheets with no gateway yet`
                : ''}
            </span>
          </div>
          <p className="text-[11px] text-slate-400 mt-2">
            {advice.outOfRange.length > 0
              ? `Add ${advice.usesMeshRouting ? 'a gateway or repeater' : 'an access point'}`
              : 'Every device is in reach'}
          </p>
        </div>
      </div>

      {/* The mesh tree: every device, the node it reads from, and the hop that follows from it */}
      {advice.usesMeshRouting && (
        <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <Layers className="w-4 h-4 text-sky-400" />
              <h2 className="text-sm font-bold text-white uppercase tracking-wider">
                Mesh links · what each device reads from
              </h2>
            </div>
            <span className="text-[11px] font-mono text-slate-400">
              {status.meshStats.directToHub} to the gateway · {status.meshStats.viaSwitch} through a switch ·{' '}
              {status.meshStats.viaRepeater} through a repeater · {status.meshStats.depth} hop(s) deep ·{' '}
              {zigbeeConfig.hubs.filter(h => (h.connection || 'wired') === 'wired').length} wired /{' '}
              {zigbeeConfig.hubs.filter(h => (h.connection || 'wired') === 'wireless').length} wireless
            </span>
          </div>

          {meshRows.length === 0 ? (
            <p className="text-xs text-slate-500">No devices placed yet, so there is nothing to link.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-[11px] text-left">
                <thead className="text-slate-400 uppercase tracking-wider text-[10px]">
                  <tr className="border-b border-slate-800">
                    <th className="py-1.5 pr-2">Device</th>
                    <th className="py-1.5 pr-2">Room</th>
                    <th className="py-1.5 pr-2">Reads from</th>
                    <th className="py-1.5 pr-2 text-center">Hops</th>
                    <th className="py-1.5 pr-2 text-right">Link</th>
                    <th className="py-1.5">Signal</th>
                  </tr>
                </thead>
                <tbody className="font-mono">
                  {meshRows.slice(0, 60).map(device => (
                    <tr key={device.id} className="border-b border-slate-800/60">
                      <td className="py-1 pr-2 text-slate-200">{device.meshLabel || '—'}</td>
                      <td className="py-1 pr-2 text-slate-400 font-sans">{device.room || 'Unknown Room'}</td>
                      <td className="py-1 pr-2">
                        {device.meshParent ? (
                          <span className="text-slate-200">
                            {device.meshParent.label}
                            <span className="text-slate-500">
                              {' '}
                              (
                              {device.meshParent.kind === 'hub'
                                ? 'gateway'
                                : device.meshParent.kind === 'repeater'
                                ? 'repeater'
                                : 'switch'}
                              {device.meshParent.estimated ? ', estimated' : ''})
                            </span>
                          </span>
                        ) : (
                          <span className="text-rose-400">nothing — out of reach</span>
                        )}
                      </td>
                      <td className="py-1 pr-2 text-center text-slate-300">{device.meshHopCount ?? 0}</td>
                      <td className="py-1 pr-2 text-right text-slate-400">
                        {device.meshParent?.distanceMeters !== undefined
                          ? `${device.meshParent.distanceMeters} m`
                          : '—'}
                      </td>
                      <td className="py-1">
                        <span
                          className={
                            device.zigbeeSignalLevel === 'strong'
                              ? 'text-emerald-400'
                              : device.zigbeeSignalLevel === 'good'
                              ? 'text-amber-300'
                              : device.zigbeeSignalLevel === 'marginal'
                              ? 'text-orange-400'
                              : 'text-rose-400'
                          }
                        >
                          {device.zigbeeSignalLevel || '—'}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <p className="text-[10px] text-slate-500 leading-relaxed">
            A repeater reads from the gateway or from a switch. A switch reads from the gateway, and when it is
            too far it reads from another switch or from a repeater. The hop count is the chain: the parent's hop
            plus one. "Estimated" means the link crosses to another sheet of the same floor, so it is a floor-plan
            reading, not a measured distance.
          </p>
        </div>
      )}

      {/* Recommended placement: local advice, no API */}
      <div className="p-5 rounded-xl bg-slate-900 border border-sky-500/30 space-y-4">
        <div className="flex items-center justify-between pb-3 border-b border-slate-800">
          <div className="flex items-center gap-2">
            <Sparkles className="w-4 h-4 text-sky-400" />
            <h2 className="text-sm font-bold text-white uppercase tracking-wider">
              Recommended placement · {advice.protocolLabel}
            </h2>
            <span className="text-[10px] px-2 py-0.5 rounded font-mono font-bold bg-emerald-500/10 text-emerald-300 border border-emerald-500/30">
              LOCAL · NO API
            </span>
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            reach {advice.effectiveRadiusMeters} m · {advice.hubsPlaced} in use
            {advice.detectedGatewayCount > 0 ? ` (${advice.detectedGatewayCount} on the plan)` : ''} /{' '}
            {advice.hubsNeeded} needed
          </span>
        </div>

        {advice.bestPosition ? (
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 p-3.5 rounded-xl bg-slate-950 border border-slate-800">
            <div className="space-y-1">
              <span className="text-xs font-bold text-white block">
                Best {advice.usesMeshRouting ? 'gateway' : 'access point'} position: X=
                {advice.bestPosition.x}, Y={advice.bestPosition.y} (page {advice.bestPosition.pageNumber})
              </span>
              <span className="text-[11px] text-slate-400 block">
                Covers {advice.bestPosition.devicesCovered} of {advice.bestPosition.totalDevices} devices on that
                page ({advice.recommendedCoveragePercent}%). Placed today: {advice.currentCoveragePercent}% of the
                project.
              </span>
            </div>
            {advice.bestPageHasGatewayFromPlan && advice.recommendedCoveragePercent >= 100 ? (
              <span className="flex items-center gap-1.5 px-3 py-1.5 bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs font-semibold rounded-lg shrink-0">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Gateway found on the plan
              </span>
            ) : (
            <button
              onClick={() =>
                onAddHub({
                  name: `${advice.usesMeshRouting ? 'Gateway' : 'Access Point'} ${zigbeeConfig.hubs.length + 1}`,
                  drawingId: advice.bestPosition!.drawingId,
                  pageNumber: advice.bestPosition!.pageNumber,
                  x: advice.bestPosition!.x,
                  y: advice.bestPosition!.y,
                  model: advice.hubTypeName,
                  maxChildNodes: advice.devicesPerHub,
                  ipOrLocationNotes: 'Placed from the recommended position (local calculation)',
                })
              }
              className="flex items-center gap-1.5 px-3 py-1.5 bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold rounded-lg shrink-0"
            >
              <Plus className="w-3.5 h-3.5" />
              {advice.bestPageHasGatewayFromPlan
                ? `Add a second ${advice.usesMeshRouting ? 'gateway' : 'AP'} here`
                : `Place ${advice.usesMeshRouting ? 'gateway' : 'AP'} here`}
            </button>
            )}
          </div>
        ) : (
          <p className="text-xs text-slate-400">{advice.actions[0]}</p>
        )}

        {advice.extraPositions.length > 0 && (
          <div className="text-[11px] text-slate-300 space-y-1">
            <span className="font-semibold text-slate-200 block">Other positions that add coverage</span>
            {advice.extraPositions.slice(0, 4).map((position, index) => (
              <div key={`${position.drawingId}-${index}`} className="font-mono text-slate-400">
                X={position.x}, Y={position.y} ·{' '}
                {position.drawingName
                  ? `${position.drawingName} · page ${position.pageNumber}`
                  : `page ${position.pageNumber}`}{' '}
                · +{position.devicesCovered} device(s)
              </div>
            ))}
          </div>
        )}

        <div className="space-y-1.5">
          <span className="text-[11px] font-bold text-slate-300 uppercase tracking-wider">What to do</span>
          <ul className="text-xs text-slate-300 list-disc pl-4 space-y-1">
            {advice.actions.map((action, index) => (
              <li key={index}>{action}</li>
            ))}
          </ul>
        </div>

        {(advice.outOfRange.length > 0 || advice.marginal.length > 0) && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            {advice.outOfRange.length > 0 && (
              <div className="p-3 rounded-lg bg-rose-500/10 border border-rose-500/30 space-y-1">
                <span className="text-[11px] font-bold text-rose-300 block">
                  Out of reach ({advice.outOfRange.length})
                </span>
                {advice.outOfRange.slice(0, 6).map(issue => (
                  <div key={issue.id} className="text-[11px] text-slate-300">
                    <span className="font-semibold">{issue.room}</span> · {issue.label}
                    <span className="text-slate-500">
                      {' '}({issue.drawingName ? `${issue.drawingName} · ` : ''}page {issue.pageNumber}) — {issue.why}
                    </span>
                  </div>
                ))}
                {advice.outOfRange.length > 6 && (
                  <span className="text-[10px] text-slate-500 block">+{advice.outOfRange.length - 6} more</span>
                )}
              </div>
            )}
            {advice.marginal.length > 0 && (
              <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 space-y-1">
                <span className="text-[11px] font-bold text-amber-300 block">
                  Edge of range, one wall decides it ({advice.marginal.length})
                </span>
                {advice.marginal.slice(0, 6).map(issue => (
                  <div key={issue.id} className="text-[11px] text-slate-300">
                    <span className="font-semibold">{issue.room}</span> · {issue.label}
                    <span className="text-slate-500">
                      {' '}({issue.drawingName ? `${issue.drawingName} · ` : ''}page {issue.pageNumber}) — {issue.why}
                    </span>
                  </div>
                ))}
                {advice.marginal.length > 6 && (
                  <span className="text-[10px] text-slate-500 block">+{advice.marginal.length - 6} more</span>
                )}
              </div>
            )}
          </div>
        )}

        <details className="text-[11px] text-slate-400">
          <summary className="cursor-pointer text-slate-300 font-semibold">Basis of this advice</summary>
          <ul className="list-disc pl-4 mt-1.5 space-y-1">
            {advice.assumptions.map((assumption, index) => (
              <li key={index}>{assumption}</li>
            ))}
          </ul>
        </details>
      </div>

      {/* Grid: Gateway Selection & RF Mesh Configuration */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Left Column: RF Wave Parameters */}
        <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-5">
          <div className="flex items-center gap-2 pb-3 border-b border-slate-800">
            <Sliders className="w-4 h-4 text-purple-400" />
            <h2 className="text-sm font-bold text-white uppercase tracking-wider">
              RF Wave Simulation Settings
            </h2>
          </div>

          {/* Indoor Reach Slider */}
          <div className="space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-300">Indoor Antenna Reach Radius</span>
              <span className="font-mono text-purple-400 font-bold tabular-nums">
                {zigbeeConfig.indoorRadiusMeters} meters
              </span>
            </div>
            <input
              type="range"
              min="6"
              max="25"
              step="1"
              value={zigbeeConfig.indoorRadiusMeters}
              onChange={e =>
                onUpdateConfig({
                  ...zigbeeConfig,
                  indoorRadiusMeters: parseInt(e.target.value, 10),
                })
              }
              className="w-full accent-purple-500 bg-slate-800 rounded-lg cursor-pointer"
            />
            <div className="flex justify-between text-[11px] text-slate-500 font-mono">
              <span>6m (Dense Concrete)</span>
              <span>12m (Standard Residential)</span>
              <span>25m (Open Commercial)</span>
            </div>
          </div>

          {/* Wall Attenuation Material */}
          <div className="space-y-2">
            <label className="text-xs font-medium text-slate-300 block">
              Building Wall Attenuation Type
            </label>
            <div className="grid grid-cols-3 gap-2">
              {[
                { id: 'concrete_brick', label: 'Concrete / Brick', factor: '0.8x Reach' },
                { id: 'drywall_gypsum', label: 'Drywall / Gypsum', factor: '0.95x Reach' },
                { id: 'open_plan', label: 'Open Layout', factor: '1.1x Reach' },
              ].map(opt => (
                <button
                  key={opt.id}
                  onClick={() =>
                    onUpdateConfig({
                      ...zigbeeConfig,
                      wallType: opt.id as WallAttenuationType,
                    })
                  }
                  className={`p-2.5 rounded-lg text-left border transition-all ${
                    zigbeeConfig.wallType === opt.id
                      ? 'bg-purple-600/10 border-purple-500 text-purple-300'
                      : 'bg-slate-800/60 border-slate-700 text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <span className="text-xs font-bold block">{opt.label}</span>
                  <span className="text-[10px] text-slate-500 font-mono">{opt.factor}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Visualization Toggles */}
          <div className="space-y-3 pt-3 border-t border-slate-800">
            <label className="flex items-center justify-between text-xs cursor-pointer">
              <span className="text-slate-300">Display Concentric RF Wave Circles</span>
              <input
                type="checkbox"
                checked={zigbeeConfig.showWaveOverlay}
                onChange={e =>
                  onUpdateConfig({
                    ...zigbeeConfig,
                    showWaveOverlay: e.target.checked,
                  })
                }
                className="w-4 h-4 accent-purple-500 rounded"
              />
            </label>

            <label className="flex items-center justify-between text-xs cursor-pointer">
              <span className="text-slate-300 flex items-center gap-1.5 font-semibold text-amber-300">
                <span className="w-2 h-2 rounded-full bg-amber-400 animate-pulse" />
                Display RF Mesh Signal Heatwave Heatmap
              </span>
              <input
                type="checkbox"
                checked={zigbeeConfig.showHeatwave}
                onChange={e =>
                  onUpdateConfig({
                    ...zigbeeConfig,
                    showHeatwave: e.target.checked,
                  })
                }
                className="w-4 h-4 accent-amber-500 rounded"
              />
            </label>

            {zigbeeConfig.showHeatwave && (
              <div className="pl-3.5 space-y-2 border-l-2 border-amber-500/40 py-1">
                <div className="flex justify-between text-[11px] text-slate-300">
                  <span>Heatwave Intensity / Bloom</span>
                  <span className="font-mono text-amber-400 font-bold">
                    {Math.round(zigbeeConfig.heatwaveIntensity * 100)}%
                  </span>
                </div>
                <input
                  type="range"
                  min="0.2"
                  max="1.0"
                  step="0.05"
                  value={zigbeeConfig.heatwaveIntensity}
                  onChange={e =>
                    onUpdateConfig({
                      ...zigbeeConfig,
                      heatwaveIntensity: parseFloat(e.target.value),
                    })
                  }
                  className="w-full accent-amber-500 bg-slate-800 rounded cursor-pointer"
                />

                <label className="flex items-center justify-between text-[11px] text-slate-300 cursor-pointer pt-1">
                  <span>Undulating Wave Pulse Animation</span>
                  <input
                    type="checkbox"
                    checked={zigbeeConfig.heatwaveAnimated}
                    onChange={e =>
                      onUpdateConfig({
                        ...zigbeeConfig,
                        heatwaveAnimated: e.target.checked,
                      })
                    }
                    className="w-3.5 h-3.5 accent-amber-500 rounded"
                  />
                </label>
              </div>
            )}

            <label className="flex items-center justify-between text-xs cursor-pointer">
              <span className="text-slate-300">Display Mesh Routing Links (Hops)</span>
              <input
                type="checkbox"
                checked={zigbeeConfig.showMeshLinks}
                onChange={e =>
                  onUpdateConfig({
                    ...zigbeeConfig,
                    showMeshLinks: e.target.checked,
                  })
                }
                className="w-4 h-4 accent-purple-500 rounded"
              />
            </label>

            <label className="flex items-center justify-between text-xs cursor-pointer">
              <span className="text-slate-300">Highlight Dead Zones with Warning Badges</span>
              <input
                type="checkbox"
                checked={zigbeeConfig.highlightDeadZones}
                onChange={e =>
                  onUpdateConfig({
                    ...zigbeeConfig,
                    highlightDeadZones: e.target.checked,
                  })
                }
                className="w-4 h-4 accent-purple-500 rounded"
              />
            </label>
          </div>
        </div>

        {/* Right Column: Placed Gateways & Add Coordinator */}
        <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-5">
          <div className="flex items-center justify-between pb-3 border-b border-slate-800">
            <div className="flex items-center gap-2">
              <Server className="w-4 h-4 text-purple-400" />
              <h2 className="text-sm font-bold text-white uppercase tracking-wider">
                Placed Zigbee Coordinators ({zigbeeConfig.hubs.length})
              </h2>
            </div>

            <button
              onClick={() => {
                const newHub: Omit<ZigbeeHub, 'id'> = {
                  name: `Gateway ${zigbeeConfig.hubs.length + 1}`,
                  drawingId: project.drawings[0]?.id || 'manual',
                  pageNumber: 1,
                  x: 350 + zigbeeConfig.hubs.length * 60,
                  y: 450,
                  model: 'ProSmart Zigbee 3.0 Ethernet Gateway',
                  maxChildNodes: 128,
                  connection: 'wired',
                  ipOrLocationNotes: 'Placed via Mesh Planner',
                };
                onAddHub(newHub);
              }}
              className="flex items-center gap-1.5 px-3 py-1 bg-purple-600/20 hover:bg-purple-600/30 text-purple-300 border border-purple-500/40 rounded-lg text-xs font-semibold transition-colors"
            >
              <Plus className="w-3.5 h-3.5" /> Add Gateway
            </button>
          </div>

          {/* List of Placed Hubs */}
          <div className="space-y-3">
            {zigbeeConfig.hubs.length === 0 ? (
              <div className="p-6 text-center border border-dashed border-slate-800 rounded-xl text-slate-500 text-xs">
                No gateways placed yet. Click "+ Add Gateway" or use the Drawing Viewer to place a coordinator.
              </div>
            ) : (
              zigbeeConfig.hubs.map(hub => (
                <div
                  key={hub.id}
                  className="p-3.5 rounded-xl bg-slate-800/60 border border-slate-700/80 flex items-center justify-between"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-xs text-white">{hub.name}</span>
                      <span className="text-[10px] px-2 py-0.5 rounded bg-purple-500/20 text-purple-300 border border-purple-500/30 font-medium">
                        {getProductSkuDetails(
                          activeProtoTab,
                          activeHardware,
                          'gateway',
                          0,
                          hub.connection || 'wired'
                        ).title}
                      </span>
                    </div>
                    <p className="text-[11px] text-slate-400">{hub.ipOrLocationNotes || 'No notes specified'}</p>
                    <p className="text-[10px] font-mono text-slate-500">
                      Coordinates: X={hub.x}, Y={hub.y} · Page {hub.pageNumber}
                    </p>
                    {/* How this coordinator reaches the network. It is a part he buys, so it is
                        printed on the BOM and the report, not only kept here. */}
                    <div className="flex items-center gap-1.5 pt-1">
                      <span className="text-[10px] uppercase tracking-wider text-slate-500">Uplink</span>
                      {(['wired', 'wireless'] as const).map(kind => {
                        const active = (hub.connection || 'wired') === kind;
                        return (
                          <button
                            key={kind}
                            onClick={() =>
                              onUpdateConfig({
                                ...zigbeeConfig,
                                hubs: zigbeeConfig.hubs.map(existing =>
                                  existing.id === hub.id ? { ...existing, connection: kind } : existing
                                ),
                              })
                            }
                            className={`px-2 py-0.5 rounded text-[10px] font-bold border transition-colors ${
                              active
                                ? kind === 'wired'
                                  ? 'bg-sky-600/20 border-sky-500 text-sky-300'
                                  : 'bg-amber-600/20 border-amber-500 text-amber-300'
                                : 'bg-slate-900/60 border-slate-700 text-slate-500 hover:text-slate-300'
                            }`}
                          >
                            {kind === 'wired' ? 'Wired' : 'Wireless'}
                          </button>
                        );
                      })}
                      <span className="text-[10px] text-slate-500">
                        {(hub.connection || 'wired') === 'wired' ? 'Ethernet / PoE' : 'its own Wi-Fi uplink'}
                      </span>
                    </div>
                  </div>

                  <button
                    onClick={() => onDeleteHub(hub.id)}
                    className="p-1.5 text-slate-400 hover:text-rose-400 transition-colors"
                    title="Remove Gateway"
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              ))
            )}
          </div>

          {/* Hardware Specifications Reference */}
          <div className="p-4 rounded-xl bg-slate-950 border border-slate-800/80 space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-300">
              <Info className="w-3.5 h-3.5 text-sky-400" />
              ProSmart Gateway Recommendations
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed">
              Standard Zigbee 3.0 rules: For every 25–30 battery sensor end-devices, maintain at least 4 mains-powered light switches acting as repeaters. In this project, all light switches and shutter controllers provide continuous AC repeater backhaul.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
};
