import React from 'react';
import { Composition } from 'remotion';
import { Sop } from './Sop';
import { totalFrames } from './plan';
import { FPS, H, W } from './theme';
import { registry } from './registry';

export const Root: React.FC = () => (
  <>
    {registry.map(({ script, timings }) => (
      <Composition key={script.no} id={`sop-${script.no}`} component={Sop} width={W} height={H} fps={FPS}
        durationInFrames={totalFrames(script, timings)} defaultProps={{ script, timings }} />
    ))}
  </>
);
