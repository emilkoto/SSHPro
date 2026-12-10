import { account } from "./account";
import { app } from "./app";
import { common } from "./common";
import { hosts } from "./hosts";
import { mock } from "./mock";
import { session } from "./session";
import { workspace } from "./workspace";

export const es = { ...common, ...app, ...hosts, ...session, ...workspace, ...account, ...mock } as const;
