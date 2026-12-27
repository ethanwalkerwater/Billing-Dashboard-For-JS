/** 小程序环境的最小声明，不为几个全局函数多装一个类型包 */
declare const wx: any;
declare const __DEMO__: boolean;
declare const __API__: string;
declare function App(o: Record<string, any> & ThisType<any>): void;
declare function getApp(): any;
declare function Page(o: Record<string, any> & ThisType<any>): void;
declare function Component(o: Record<string, any> & ThisType<any>): void;
