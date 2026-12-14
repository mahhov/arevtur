// Runs a Lua script on the lua51.dll found in the current directory; i.e. on Path of Building's
// own LuaJIT build when started with cwd = the PoB install, which is how pobApi.js starts it.
//
// Why not the bundled luajit.exe: PoB's Lua only has to run on the LuaJIT PoB ships, and PoB has
// started using syntax (`+=`, `continue`) that older LuaJIT builds can't parse. A stock luajit.exe
// is also link-locked to the exact LuaJIT build it came from, so it can't be pointed at PoB's dll.
// This host only uses the stable Lua 5.1 C API, so it keeps working when PoB updates its LuaJIT.
//
// Build (the C# compiler ships with Windows):
//   C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe /nologo /optimize /platform:x64
//     /out:pobLuaHost.exe pobLuaHost.cs
//
// Usage: pobLuaHost.exe <script.lua> [args...]

using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

static class PobLuaHost {
	const string LuaDll = "lua51.dll";
	const int LuaGlobalsIndex = -10002;

	[DllImport("kernel32", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern IntPtr LoadLibraryW(string path);

	[DllImport("kernel32", CharSet = CharSet.Ansi, ExactSpelling = true, SetLastError = true)]
	static extern IntPtr GetProcAddress(IntPtr module, string name);

	// The Lua functions are bound by hand, to the dll loaded by full path below, instead of with
	// [DllImport("lua51.dll")]; that would prefer a lua51.dll sitting next to this exe (the one
	// bundled for luajit.exe) and we'd end up with 2 different Lua runtimes in the process.
	[UnmanagedFunctionPointer(CallingConvention.Cdecl)]
	delegate IntPtr NewState();

	[UnmanagedFunctionPointer(CallingConvention.Cdecl)]
	delegate void OpenLibs(IntPtr L);

	[UnmanagedFunctionPointer(CallingConvention.Cdecl)]
	delegate int LoadBuffer(IntPtr L, byte[] buffer, UIntPtr size, byte[] chunkName);

	[UnmanagedFunctionPointer(CallingConvention.Cdecl)]
	delegate int PCall(IntPtr L, int argCount, int resultCount, int errorHandlerIndex);

	[UnmanagedFunctionPointer(CallingConvention.Cdecl)]
	delegate void CreateTable(IntPtr L, int arraySize, int recordSize);

	[UnmanagedFunctionPointer(CallingConvention.Cdecl)]
	delegate void PushLString(IntPtr L, byte[] s, UIntPtr size);

	[UnmanagedFunctionPointer(CallingConvention.Cdecl)]
	delegate void RawSetI(IntPtr L, int index, int n);

	[UnmanagedFunctionPointer(CallingConvention.Cdecl)]
	delegate void SetField(IntPtr L, int index, byte[] key);

	[UnmanagedFunctionPointer(CallingConvention.Cdecl)]
	delegate void GetField(IntPtr L, int index, byte[] key);

	[UnmanagedFunctionPointer(CallingConvention.Cdecl)]
	delegate IntPtr ToLString(IntPtr L, int index, out UIntPtr size);

	static IntPtr lua;

	static T Bind<T>(string name) where T : class {
		IntPtr address = GetProcAddress(lua, name);
		if (address == IntPtr.Zero)
			throw new MissingMethodException(LuaDll + " has no export " + name);
		return (T)(object)Marshal.GetDelegateForFunctionPointer(address, typeof(T));
	}

	// null terminated utf8
	static byte[] Z(string s) {
		return Encoding.UTF8.GetBytes(s + "\0");
	}

	static int Fail(string message) {
		Console.Error.WriteLine("pobLuaHost: " + message);
		return 1;
	}

	static int Main(string[] args) {
		if (args.Length < 1)
			return Fail("usage: pobLuaHost.exe <script.lua> [args...]");

		// Full path, so it's PoB's dll and nothing else. The C modules PoB loads later (lua-utf8,
		// lzip, ...) import lua51.dll by name and so bind to this already loaded module.
		string dllPath = Path.Combine(Directory.GetCurrentDirectory(), LuaDll);
		lua = LoadLibraryW(dllPath);
		if (lua == IntPtr.Zero)
			return Fail("could not load " + dllPath + ", error " + Marshal.GetLastWin32Error());

		NewState luaL_newstate;
		OpenLibs luaL_openlibs;
		LoadBuffer luaL_loadbuffer;
		PCall lua_pcall;
		CreateTable lua_createtable;
		PushLString lua_pushlstring;
		RawSetI lua_rawseti;
		SetField lua_setfield;
		GetField lua_getfield;
		ToLString lua_tolstring;
		byte[] script;
		try {
			luaL_newstate = Bind<NewState>("luaL_newstate");
			luaL_openlibs = Bind<OpenLibs>("luaL_openlibs");
			luaL_loadbuffer = Bind<LoadBuffer>("luaL_loadbuffer");
			lua_pcall = Bind<PCall>("lua_pcall");
			lua_createtable = Bind<CreateTable>("lua_createtable");
			lua_pushlstring = Bind<PushLString>("lua_pushlstring");
			lua_rawseti = Bind<RawSetI>("lua_rawseti");
			lua_setfield = Bind<SetField>("lua_setfield");
			lua_getfield = Bind<GetField>("lua_getfield");
			lua_tolstring = Bind<ToLString>("lua_tolstring");
			script = File.ReadAllBytes(args[0]);
		} catch (Exception e) {
			return Fail(e.Message);
		}

		// like luaL_loadfile, tolerate a leading `#` line by turning it into a comment
		if (script.Length > 1 && script[0] == (byte)'#')
			script[0] = script[1] = (byte)'-';

		IntPtr L = luaL_newstate();
		if (L == IntPtr.Zero)
			return Fail("could not create lua state");
		luaL_openlibs(L);

		Func<int, string> stackString = index => {
			UIntPtr size;
			IntPtr pointer = lua_tolstring(L, index, out size);
			if (pointer == IntPtr.Zero)
				return "(error object is not a string)";
			byte[] bytes = new byte[(int)size];
			Marshal.Copy(pointer, bytes, 0, bytes.Length);
			return Encoding.UTF8.GetString(bytes);
		};

		// global `arg`, same layout as the lua/luajit command line tools: arg[0] is the script
		lua_createtable(L, args.Length, 0);
		for (int i = 0; i < args.Length; i++) {
			byte[] arg = Encoding.UTF8.GetBytes(args[i]);
			lua_pushlstring(L, arg, (UIntPtr)arg.Length);
			lua_rawseti(L, -2, i);
		}
		lua_setfield(L, LuaGlobalsIndex, Z("arg"));

		// stack: [debug, debug.traceback, chunk]
		lua_getfield(L, LuaGlobalsIndex, Z("debug"));
		lua_getfield(L, -1, Z("traceback"));
		if (luaL_loadbuffer(L, script, (UIntPtr)script.Length, Z("@" + args[0])) != 0)
			return Fail(stackString(-1));
		if (lua_pcall(L, 0, 0, 2) != 0)
			return Fail(stackString(-1));
		return 0;
	}
}
