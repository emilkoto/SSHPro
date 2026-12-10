import { account } from "./account";
import { app } from "./app";
import { common } from "./common";
import { hosts } from "./hosts";
import { mobile } from "./mobile";
import { mock } from "./mock";
import { session } from "./session";
import { workspace } from "./workspace";

export const es = { ...common, ...app, ...hosts, ...session, ...workspace, ...account, ...mobile, ...mock } as const;
