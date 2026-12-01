import CircleStackIcon from '@heroicons/react/24/outline/CircleStackIcon';
import { formatSize } from '~/utils/intl';
import Stat from './Stat';
import Stats from './Stats';

type Props = {
  size: number;
  limit?: { maxSize: number | null; strategy: string };
};

export const StorageStats = ({ size, limit }: Props) => {
  return (
    <>
      <Stats>
        <Stat icon={<CircleStackIcon className="w-8 h-8" />} title="Artifacts size" value={formatSize(size)} description={'Total size of the cached artifacts'} />
        {limit?.maxSize ? (
          <Stat
            icon={<CircleStackIcon className="w-8 h-8" />}
            title="Storage limit"
            value={`${Math.min(100, Math.round((size / limit.maxSize) * 100))}% of ${formatSize(limit.maxSize)}`}
            description={limit.strategy === 'evict' ? 'Least recently used artifacts are evicted when full' : 'New artifacts are refused when full'}
          />
        ) : null}
      </Stats>
    </>
  );
};

export default StorageStats;
