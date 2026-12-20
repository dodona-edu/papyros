import { Backend, RunMode, WorkerDiagnostic } from "../../Backend";
import { BackendEvent } from "../../../communication/BackendEvent";
import { loadPyodide, PyodideInterface } from "pyodide";
import { PyProxy } from "pyodide/ffi";
import { defaultPyodideLoader, loadPyodideAndPackage } from "../../../sync/pyodide";
import { SyncExtras } from "../../../sync/expose";
import { toPyodideBootError } from "../../../sync/errors";

const pythonPackageUrl = new URL("./python_package.tar.gz.load_by_url", import.meta.url).href;

/**
 * Implementation of a Python backend for Papyros
 * Powered by Pyodide (https://pyodide.org/)
 */
export class PythonWorker extends Backend {
    private pyodide: PyodideInterface;
    private papyros: PyProxy | undefined;
    /**
     * Promise to asynchronously install imports needed by the code
     */
    private installPromise: Promise<void> | null;
    constructor() {
        super();
        this.pyodide = {} as PyodideInterface;
        this.installPromise = null;
    }

    private static convert(data: any): any {
        return data.toJs ? data.toJs({ dict_converter: Object.fromEntries }) : data;
    }

    private static async getPyodide(indexURL: string | undefined): Promise<PyodideInterface> {
        const load = (): Promise<PyodideInterface> =>
            indexURL === undefined ? defaultPyodideLoader() : loadPyodide({ indexURL });
        return await loadPyodideAndPackage({ url: pythonPackageUrl, format: ".tgz" }, () =>
            load().catch((error) => {
                throw toPyodideBootError(error);
            }),
        );
    }

    public async launch(
        onEvent: (e: BackendEvent) => void,
        pyodideAssetURL: string | undefined,
        allowJspi: boolean = true,
    ): Promise<void> {
        await super.launch(onEvent, pyodideAssetURL, allowJspi);
        this.pyodide = await PythonWorker.getPyodide(pyodideAssetURL);
        // Python calls our function with a PyProxy dict or a Js Map,
        // These must be converted to a PapyrosEvent (JS Object) to allow message passing
        this.papyros = this.pyodide.pyimport("papyros").Papyros.callKwargs({
            callback: (e: any) => {
                const converted = PythonWorker.convert(e);
                return this.onEvent(converted);
            },
            buffer_constructor: (cb: (e: BackendEvent) => void) => {
                this.queue.setCallback(cb);
                return this.queue;
            },
        });
        // preload micropip to allow installing packages
        await (this.pyodide as any).loadPackage("micropip");
        this.jspi = allowJspi && (await PythonWorker.detectJspi(this.pyodide));
    }

    /**
     * Whether Pyodide can suspend the wasm stack here, so input() can await a promise
     * instead of blocking on the channel.
     *
     * can_run_sync() is asked from inside an async def entered through a plain PyProxy
     * call, which is exactly how run_async is invoked. That covers browser support,
     * Pyodide build support and the calling convention in one go, and it fails closed:
     * anything unexpected leaves the channel transport in place.
     * @param {PyodideInterface} pyodide The loaded interpreter
     * @return {Promise<boolean>} Whether stack switching is available
     */
    private static async detectJspi(pyodide: PyodideInterface): Promise<boolean> {
        const probe = pyodide.runPython(
            [
                "async def __papyros_jspi_probe():",
                "    from pyodide.ffi import can_run_sync",
                "    return can_run_sync()",
                "__papyros_jspi_probe",
            ].join("\n"),
        );
        try {
            return (await probe()) === true;
        } catch {
            return false;
        } finally {
            probe.destroy();
        }
    }

    /**
     * Helper method to install imports and prevent race conditions with double downloading.
     * Installs are serialized (chained) so concurrent calls don't download the same
     * package twice, but every call still installs the imports for ITS OWN code.
     * A single shared promise must not be reused across calls: otherwise a call could
     * ride on an install started for different code (e.g. the editor's empty initial
     * buffer while it is still linting the real code), leaving its own imports
     * uninstalled and producing a spurious "unable to import X" lint error.
     * @param {string} code The code containing import statements
     * @param {function(BackendEvent):void} onEvent Callback for the loading events of this install
     */
    private async installImports(code: string, onEvent: (e: BackendEvent) => void): Promise<void> {
        const callback = (e: any): void => onEvent(PythonWorker.convert(e));
        const install = (): Promise<void> | undefined =>
            this.papyros?.install_imports.callKwargs({ source_code: code, callback });
        // Chain onto any in-flight install (ignoring its outcome) so this call's
        // imports are installed after it, without concurrent double-downloads.
        this.installPromise = (this.installPromise ?? Promise.resolve()).then(install, install);
        await this.installPromise;
    }

    public override runModes(code: string): Array<RunMode> {
        let modes = super.runModes(code);
        if (this.papyros?.has_doctests(code)) {
            modes = [RunMode.Doctest, ...modes];
        }
        modes = [RunMode.Debug, ...modes];
        return modes;
    }

    public override async runCode(extras: SyncExtras, code: string, mode = "exec", maxSteps?: number): Promise<any> {
        this.extras = extras;
        if (extras.interruptBuffer) {
            this.pyodide.setInterruptBuffer(extras.interruptBuffer);
        }
        await this.installImports(code, this.onEvent);
        return await this.papyros?.run_async.callKwargs({
            source_code: code,
            mode: mode,
            max_steps: maxSteps,
        });
    }

    public override async lintCode(code: string): Promise<Array<WorkerDiagnostic>> {
        await this.installImports(code, this.onEventOutsideRun);
        return PythonWorker.convert(this.papyros?.lint(code) || []);
    }

    public override async provideFiles(
        inlineFiles: Record<string, string>,
        hrefFiles: Record<string, string>,
    ): Promise<string[]> {
        const failedFiles = await this.papyros?.provide_files.callKwargs({
            inline_files: JSON.stringify(inlineFiles),
            href_files: JSON.stringify(hrefFiles),
            callback: (e: any) => this.onEventOutsideRun(PythonWorker.convert(e)),
        });
        return PythonWorker.convert(failedFiles || []);
    }

    public override async deleteFile(name: string): Promise<void> {
        await this.papyros?.delete_file(name);
    }

    public override async clearWorkspace(): Promise<void> {
        await this.papyros?.clear_workspace();
    }

    public override async updateFile(name: string, content: string, binary: boolean): Promise<void> {
        await this.papyros?.update_file(name, content, binary);
    }

    public override async renameFile(oldName: string, newName: string): Promise<void> {
        await this.papyros?.rename_file(oldName, newName);
    }
}
