import {day,dayLength} from './diary.js';
import {planner} from './planner.js';
import {chat} from './chat.js';

export async function briefing(tool,args,identity,query) {
  const now=Date.now();
  const weekly=args.mode==='weekly';
  const report=await planner('family_summary',{
    from:day(now-(weekly?6:0)*dayLength),to:day(now)
  },identity,query);
  const upcoming=await planner('family_summary',{
    from:day(now+dayLength),to:day(now+(weekly?7:1)*dayLength)
  },identity,query);
  const result={mode:args.mode,today:day(now),report,upcoming};
  if (args.includeInbox) {
    result.inbox=await chat('inbox',{dialogs:8,depth:20,from:day(now-(weekly?6:0)*dayLength),to:day(now)},identity,query);
  }
  return result;
}
