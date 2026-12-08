'use client';

import { BarChart, LineChart } from 'echarts/charts';
import {
  AxisPointerComponent,
  DataZoomComponent,
  GridComponent,
  LegendComponent,
  TooltipComponent,
} from 'echarts/components';
import * as echarts from 'echarts/core';
import { CanvasRenderer } from 'echarts/renderers';
import { useEffect, useRef } from 'react';

echarts.use([
  LineChart,
  BarChart,
  GridComponent,
  TooltipComponent,
  LegendComponent,
  DataZoomComponent,
  AxisPointerComponent,
  CanvasRenderer,
]);

export type ChartOption = echarts.EChartsCoreOption;
export type ChartInstance = echarts.ECharts;
type Handlers = Record<string, (event: unknown, chart: ChartInstance) => void>;

/**
 * One ECharts chart: created on mount, its option replaced (not merged) whenever it changes,
 * resized with its box, disposed on unmount.
 */
export function EChart({
  option,
  handlers,
  className,
  label,
}: {
  option: ChartOption;
  handlers?: Handlers;
  className?: string;
  /** Accessible name of the chart (its data is also in the summary table). */
  label: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<ChartInstance | null>(null);
  const handlersRef = useRef(handlers);

  useEffect(() => {
    handlersRef.current = handlers;
  }, [handlers]);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const instance = echarts.init(el, null, { renderer: 'canvas' });
    chart.current = instance;
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(el);
    return () => {
      observer.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    chart.current?.setOption(option, { notMerge: true });
  }, [option]);

  const names = Object.keys(handlers ?? {}).join(',');
  useEffect(() => {
    const instance = chart.current;
    if (!instance || names === '') return;
    const bound = names.split(',').map((name) => {
      const fn = (event: unknown) => handlersRef.current?.[name]?.(event, instance);
      instance.on(name, fn);
      return [name, fn] as const;
    });
    return () => {
      for (const [name, fn] of bound) instance.off(name, fn);
    };
  }, [names]);

  return <div ref={box} role="img" aria-label={label} className={className} />;
}
